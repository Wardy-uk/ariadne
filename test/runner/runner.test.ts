// The runner end to end, against a scratch git repo, with a fake `claude` (fake-claude.mjs) in place of the real one.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from '../../src/core/job.js';
import { processImage } from '../../src/runner/processes.js';
import { Runner, type RunnerOptions } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';

// Each step spawns node a few times (auth check, fake claude, git, taskkill): slow on Windows, so allow more than 5s.
vi.setConfig({ testTimeout: 30_000 });

const FAKE = resolve('test/runner/fake-claude.mjs');
const HOOK = resolve('hook/permission-request.mjs');

let root: string;
let repo: string;
let state: string;
let stores: Store[];
let runners: Runner[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-test-'));
  repo = join(root, 'repo');
  state = join(root, 'fake');
  mkdirSync(repo);
  mkdirSync(state);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  writeFileSync(join(repo, 'README.md'), 'scratch\n');
  git('add', '.');
  git('commit', '-q', '-m', 'start');
  stores = [];
  runners = [];
});

afterEach(() => {
  for (const r of runners) r.stop();
  for (const s of stores) s.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

type Script = Record<string, object[]>;

async function startRunner(script: Script, extra: Partial<RunnerOptions> & { env?: NodeJS.ProcessEnv } = {}): Promise<Runner> {
  const store = new Store(join(root, 'jobs.sqlite'));
  stores.push(store);
  const runner = new Runner({
    store,
    dataDir: join(root, 'data'),
    claude: { file: process.execPath, args: [FAKE] },
    hookScript: HOOK,
    approvalTimeoutMs: 60_000,
    ...extra,
    env: { ...process.env, FAKE_STATE: state, FAKE_SCRIPT: JSON.stringify(script), ...extra.env },
  });
  runners.push(runner);
  await runner.start();
  return runner;
}

function jobOf(): Job {
  const store = stores[stores.length - 1] as Store;
  return store.getJob('job-1') as Job;
}

async function until(what: string, ok: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}. Job: ${JSON.stringify(jobOf())}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

interface LoggedRun {
  step: string;
  sessionId: string;
  resume: boolean;
  prompt: string;
  apiKeyInEnv: boolean;
  decision?: { behavior: string };
}

function logged(): LoggedRun[] {
  const file = join(state, 'runs.log');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as LoggedRun);
}
const runsOf = (step: string) => logged().filter((r) => r.step === step && r.decision === undefined);

const BRIEF = { '.work-loop/brief.md': "# Brief\n\n## How we'll know it's done\nIt works.\n\n**Visible change:** yes\n" };
const PLAN = { '.work-loop/plan.md': '# Plan\n' };
const findings = (open: number) => ({ '.work-loop/findings.md': `1. Something (open)\n\nOpen findings: ${open}\n` });

const addJob = (r: Runner) => r.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo });

describe('a job through every step', () => {
  it('asks, waits for the plan, takes an approval, fixes a finding, and reaches the PR gate', async () => {
    const runner = await startRunner(
      {
        understand: [{ ask: 'Which file should greet?' }, { write: BRIEF }],
        plan: [{ write: PLAN }],
        build: [{ permission: { tool: 'Bash', input: { command: 'npm test' } }, write: { 'greet.txt': 'hello' } }],
        review: [{ write: findings(1) }],
        fix: [{ write: { 'greet.txt': 'hello, world' } }],
        recheck: [{ write: findings(0) }],
      },
      { env: { ANTHROPIC_API_KEY: 'must-not-pass' } },
    );
    addJob(runner);

    await until('the question', () => jobOf().waiting?.kind === 'question');
    expect(jobOf().waiting).toEqual({ kind: 'question', text: 'Which file should greet?' });
    expect(runner.dispatch('job-1', { type: 'QuestionAnswered', answer: 'greet.txt' })).toBeNull();

    await until('the plan gate', () => jobOf().waiting?.kind === 'approve-plan');
    expect(runner.dispatch('job-1', { type: 'PlanApproved' })).toBeNull();

    await until('the approval card', () => jobOf().approvals.length === 1);
    const approval = jobOf().approvals[0];
    expect(approval?.summary).toBe('Bash: npm test');
    expect(runner.answerApproval(approval?.id ?? '', true)).toBeNull();

    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(jobOf().stage).toBe('pr');

    const [ask, answered] = runsOf('understand');
    expect(answered?.resume).toBe(true);
    expect(answered?.sessionId).toBe(ask?.sessionId);
    expect(answered?.prompt).toContain("You asked Nick:\nWhich file should greet?\n\nNick's answer:\ngreet.txt");
    // The author session carries on into the plan; the builder carries on into the fix; reviewers are fresh.
    expect(runsOf('plan')[0]).toMatchObject({ resume: true, sessionId: ask?.sessionId });
    const build = runsOf('build')[0];
    expect(build?.resume).toBe(false);
    expect(runsOf('fix')[0]).toMatchObject({ resume: true, sessionId: build?.sessionId });
    const reviewers = [runsOf('review')[0], runsOf('recheck')[0]];
    for (const r of reviewers) expect(r?.resume).toBe(false);
    expect(new Set([ask?.sessionId, build?.sessionId, ...reviewers.map((r) => r?.sessionId)]).size).toBe(4);

    expect(logged().find((r) => r.decision)?.decision).toEqual({ behavior: 'allow' });
    expect(logged().every((r) => r.decision !== undefined || r.apiKeyInEnv === false)).toBe(true);

    const runs = (stores[0] as Store).runsFor('job-1');
    expect(runs.map((r) => r.step)).toEqual(['understand', 'understand', 'plan', 'build', 'review', 'fix', 'recheck']);
    expect(runs.every((r) => r.apiKeySource === 'none' && r.endedAt !== null)).toBe(true);
  });
});

describe('restarting the app', () => {
  it('ends the step it left running, and resumes its session with the restart message', async () => {
    const script = {
      understand: [{ write: { '.work-loop/brief.md': 'Visible change: no' } }],
      build: [{ sleepMs: 60_000 }, { write: { 'greet.txt': 'hello' } }],
      review: [{ write: findings(0) }],
    };
    const first = await startRunner(script);
    addJob(first);
    await until('the build step running', () => (stores[0] as Store).runsFor('job-1').some((r) => r.step === 'build' && r.pid !== null));
    const orphan = (stores[0] as Store).runsFor('job-1').find((r) => r.step === 'build')?.pid as number;
    first.halt(); // as a crash: the build's process is left running

    expect(processImage(orphan)).not.toBeNull();
    await startRunner(script);
    await until('the left-behind build process to end', () => processImage(orphan) === null, 5000);

    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    const [crashed, resumed] = runsOf('build');
    expect(resumed).toMatchObject({ resume: true, sessionId: crashed?.sessionId });
    expect(resumed?.prompt).toContain('The app restarted while this step was running.');
    expect((stores[1] as Store).runsFor('job-1').filter((r) => r.step === 'build').map((r) => r.outcome)).toEqual([
      'interrupted',
      'finished',
    ]);
  });

  it('starts the session under the same id when it was never written', async () => {
    const script = { understand: [{ sleepMs: 60_000 }, { write: { '.work-loop/brief.md': 'Visible change: no' } }] };
    const first = await startRunner(script);
    addJob(first);
    await until('the understand session written', () => existsSync(join(state, 'sessions')));
    first.halt();
    rmSync(join(state, 'sessions'), { recursive: true }); // as if it crashed before the session's first write

    await startRunner({ ...script, build: [{ sleepMs: 60_000 }] });
    await until('the build step', () => jobOf().step === 'build');
    const [, failedResume, fresh] = runsOf('understand');
    expect(failedResume?.resume).toBe(true);
    expect(fresh).toMatchObject({ resume: false, sessionId: failedResume?.sessionId });
  });
});

describe('only on the claude.ai login', () => {
  it('stops the card when a run reports an API key', async () => {
    const runner = await startRunner({}, { env: { FAKE_KEY_SOURCE: 'ANTHROPIC_API_KEY' } });
    addJob(runner);
    await until('the card to stop', () => jobOf().stopped !== null);
    expect(jobOf().stopped?.reason).toContain('apiKeySource "ANTHROPIC_API_KEY"');
  });

  it('runs no step when claude is not signed in with claude.ai', async () => {
    const runner = await startRunner({}, { env: { FAKE_AUTH: 'console' } });
    addJob(runner);
    await until('the card to stop', () => jobOf().stopped !== null);
    expect(jobOf().stopped?.reason).toContain('not a claude.ai subscription');
    expect(logged()).toEqual([]);
  });
});

describe('approvals', () => {
  it('pauses the step as a question when an approval waits too long, then asks again on resume', async () => {
    const runner = await startRunner(
      {
        understand: [{ write: { '.work-loop/brief.md': 'Visible change: no' } }],
        build: [{ permission: { tool: 'Bash', input: { command: 'rm -rf build' } } }, { sleepMs: 60_000 }],
      },
      { approvalTimeoutMs: 300 },
    );
    addJob(runner);
    await until('the question', () => jobOf().waiting?.kind === 'question');
    const waiting = jobOf().waiting;
    expect(waiting?.kind === 'question' && waiting.text).toContain('Bash: rm -rf build');
    expect(jobOf().approvals).toEqual([]);

    expect(runner.dispatch('job-1', { type: 'QuestionAnswered', answer: 'go ahead' })).toBeNull();
    await until('the resumed build', () => runsOf('build').length === 2);
    expect(runsOf('build')[1]?.prompt).toContain("Nick's answer:\ngo ahead");
  });

  it('denies a prompt from a job with no step running', async () => {
    const runner = await startRunner({});
    const res = await fetch(`http://127.0.0.1:${runner.serverPort}/permission/nobody`, {
      method: 'POST',
      body: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }),
    });
    expect(await res.json()).toMatchObject({ behavior: 'deny' });
  });
});
