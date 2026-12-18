// Budgets that pause and the safety check's cost, through the runner against a scratch repo and the fake claude
// (17 Dec 2026). The fake's runs cost $0.01 each unless a script action says; its safety check costs $0.004 (100 tokens in, 20 out).

import { execFileSync } from '../helpers/proc.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Job, waitsOnYou } from '../../src/core/job.js';
import { Runner, type RunnerOptions } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';

vi.setConfig({ testTimeout: 30_000 });

const FAKE = resolve('test/runner/fake-claude.mjs');
const HOOK = resolve('hook/permission-request.mjs');
const SAFE_REMOVE = resolve('test/runner/fake-safe-remove.mjs');
const TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';

let root: string;
let repo: string;
let state: string;
let stores: Store[];
let runners: Runner[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-budget-'));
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
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(root, 'origin.git')]);
  git('remote', 'add', 'origin', join(root, 'origin.git'));
  git('push', '-q', 'origin', 'main');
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
    safeRemove: SAFE_REMOVE,
    approvalTimeoutMs: 60_000,
    ...extra,
    env: { ...process.env, FAKE_STATE: state, FAKE_SCRIPT: JSON.stringify(script), ...extra.env },
  });
  runners.push(runner);
  await runner.start();
  return runner;
}

const store = (): Store => stores[stores.length - 1] as Store;
const jobOf = (): Job => store().getJob('job-1') as Job;

async function until(what: string, ok: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}. Job: ${JSON.stringify(jobOf())}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const settings = (value: unknown): void => {
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(join(root, 'data', 'settings.json'), JSON.stringify({ budget: value }));
};
const stepsRun = (): string[] => store().runsFor('job-1').map((r) => r.step as string);
const addJob = (r: Runner) => r.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo });

const DONE_WHEN = { '.work-loop/done-when.md': 'greet.txt says hello.\n' };
const BRIEF_NO = { '.work-loop/brief.md': 'Visible change: no', ...DONE_WHEN };
const findings = (open: number) => ({ '.work-loop/findings.md': `1. Something (open)\n\nOpen findings: ${open}\n` });

describe('a job over its budget pauses, and Continue carries on (checks 13 and 14)', () => {
  it('holds the next run when the cost limit is reached: nothing spawns, the card names the limit and a handoff with no token in it', async () => {
    settings({ cost: 0.015 }); // understand 0.01 + build 0.01 reaches it before the review
    const runner = await startRunner({
      understand: [{ write: BRIEF_NO }],
      build: [{ write: { 'greet.txt': 'hello', '.work-loop/summary.md': `# Add a greeting\n\nDone. (a stray ${TOKEN} in the notes)\n` } }],
      review: [{ write: findings(0) }],
    });
    await runner.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo });
    await until('the budget card', () => jobOf().waiting?.kind === 'budget');
    const job = jobOf();
    const wait = job.waiting;
    expect(wait).toMatchObject({ kind: 'budget', limit: 'cost', max: 0.015, held: { step: 'review' } });
    expect(waitsOnYou(job)).toBe(true);
    expect(job.running).toBe(false);
    // Paused before the run, so nothing was killed and nothing was lost.
    expect(stepsRun()).toEqual(['understand', 'build']);
    expect(job.stepFailures ?? []).toEqual([]);
    const handoff = wait?.kind === 'budget' ? wait.handoff : '';
    expect(handoff).toContain('Add a greeting');
    expect(handoff).toContain('understand');
    expect(handoff).not.toContain(TOKEN);
    expect(JSON.stringify(job)).not.toContain(TOKEN);
  });

  it('Continue raises the limit by the stated amount and starts the held run; the job then goes on to its gate', async () => {
    settings({ cost: 0.015 });
    const runner = await startRunner({
      understand: [{ write: BRIEF_NO }],
      build: [{ write: { 'greet.txt': 'hello' } }],
      review: [{ write: findings(0) }],
    });
    await addJob(runner);
    await until('the budget card', () => jobOf().waiting?.kind === 'budget');
    const raise = jobOf().waiting?.kind === 'budget' ? (jobOf().waiting as { raiseBy: number }).raiseBy : 0;
    expect(raise).toBeGreaterThan(0);
    expect(runner.dispatch('job-1', { type: 'BudgetContinue' })).toBeNull();
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(stepsRun()).toEqual(['understand', 'build', 'review']);
    expect(jobOf().budgetExtra).toEqual({ cost: raise });
  });

  it('Stop ends the job, keeping its record, and no further run starts', async () => {
    settings({ cost: 0.015 });
    const runner = await startRunner({
      understand: [{ write: BRIEF_NO }],
      build: [{ write: { 'greet.txt': 'hello' } }],
      review: [{ write: findings(0) }],
    });
    await addJob(runner);
    await until('the budget card', () => jobOf().waiting?.kind === 'budget');
    expect(runner.dispatch('job-1', { type: 'BudgetStop' })).toBeNull();
    await until('the job done', () => jobOf().stage === 'done');
    expect(jobOf().closed?.reason).toMatch(/stopped at its budget/);
    expect(stepsRun()).toEqual(['understand', 'build']);
  });

  it('a run that goes past one step cost limit is allowed to finish; the pause comes before the next run', async () => {
    settings({ stepCost: 0.05 });
    const runner = await startRunner({
      understand: [{ write: BRIEF_NO }],
      build: [{ cost: 0.5, write: { 'greet.txt': 'hello' } }],
      review: [{ write: findings(0) }],
    });
    await addJob(runner);
    await until('the budget card', () => jobOf().waiting?.kind === 'budget');
    expect(jobOf().waiting).toMatchObject({ kind: 'budget', limit: 'stepCost', max: 0.05, held: { step: 'review' } });
    const build = store().runsFor('job-1').find((r) => r.step === 'build');
    expect(build?.outcome).toBe('finished');
    // The raise covers the overshoot, so Continue does not pause again at once.
    const raiseBy = (jobOf().waiting as { raiseBy: number }).raiseBy;
    expect(0.05 + raiseBy).toBeGreaterThan(0.5);
    expect(runner.dispatch('job-1', { type: 'BudgetContinue' })).toBeNull();
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
  });

  it('no limit set and fewer than ten merged jobs: a job is never paused', async () => {
    const runner = await startRunner({
      understand: [{ write: BRIEF_NO }],
      build: [{ write: { 'greet.txt': 'hello' } }],
      review: [{ write: findings(0) }],
    });
    await addJob(runner);
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(jobOf().budgetHits ?? {}).toEqual({});
  });

  it("a repo's own limit, from repos.json, wins over Options'", async () => {
    settings({ cost: 100 });
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [repo]: { budget: { cost: 0.015 } } }));
    const runner = await startRunner({
      understand: [{ write: BRIEF_NO }],
      build: [{ write: { 'greet.txt': 'hello' } }],
      review: [{ write: findings(0) }],
    });
    await addJob(runner);
    await until('the budget card', () => jobOf().waiting?.kind === 'budget');
    expect(jobOf().waiting).toMatchObject({ limit: 'cost', max: 0.015 });
  });

  it('a repo budget that does not read stops the step naming the field, until fixed', async () => {
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [repo]: { budget: { cost: -1 } } }));
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }] });
    await addJob(runner);
    await until('the step stopped', () => jobOf().stopped !== null && jobOf().stopped !== undefined);
    expect(jobOf().stopped?.reason).toMatch(/budget/);
    expect(jobOf().stopped?.reason).toMatch(/Fix it, then Resume/);
  });
});

describe('the safety check is recorded, one row per check (check 6)', () => {
  const SAFE_LOCAL = 'VERDICT: SAFE_LOCAL\nWHY: it only touches the job copy.\nQUESTION: Let this job run it?\nYES: It runs.';

  it('stores the tokens, cost, action class and verdict of a check that let a command through with no card', async () => {
    const runner = await startRunner(
      {
        understand: [{ write: BRIEF_NO }],
        build: [{ permission: { tool: 'Bash', input: { command: 'rm -rf build' } }, write: { 'greet.txt': 'hello' } }],
        review: [{ write: findings(0) }],
      },
      { assessApprovals: true, env: { FAKE_VERDICT: SAFE_LOCAL } },
    );
    await addJob(runner);
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    const rows = store().safetyChecks();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      jobId: 'job-1',
      step: 'build',
      actionClass: 'rm',
      verdict: 'allow-local',
      savedCard: true,
      inputTokens: 100,
      outputTokens: 20,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      costUsd: 0.004,
    });
    // The command itself is never kept, only its class.
    expect(JSON.stringify(rows)).not.toContain('rm -rf');
  });

  it('stores a card-shown check as such, with no card saved', async () => {
    const runner = await startRunner(
      {
        understand: [{ write: BRIEF_NO }],
        build: [{ permission: { tool: 'Bash', input: { command: 'git push origin main' } }, write: { 'greet.txt': 'hello' } }],
        review: [{ write: findings(0) }],
      },
      { assessApprovals: true, env: { FAKE_VERDICT: SAFE_LOCAL } },
    );
    await addJob(runner);
    await until('the card', () => jobOf().approvals.length === 1);
    expect(runner.answerApproval(jobOf().approvals[0]?.id ?? '', false)).toBeNull();
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(store().safetyChecks()).toMatchObject([{ actionClass: 'git push', verdict: 'card', savedCard: false, costUsd: 0.004 }]);
  });

  it('stores nothing for a read-only command, a repo command or a command the static rules decide', async () => {
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [repo]: { commands: { testFile: 'node backend/scripts/run-tests.js' } } }));
    const runner = await startRunner(
      {
        understand: [{ write: BRIEF_NO }],
        build: [{ permission: [{ tool: 'Bash', input: { command: 'git status' } }, { tool: 'Bash', input: { command: 'WALL_REPORT=1 node backend/scripts/run-tests.js a.test.js' } }], write: { 'greet.txt': 'hello' } }],
        review: [{ write: findings(0) }],
      },
      { assessApprovals: true, env: { FAKE_VERDICT: SAFE_LOCAL } },
    );
    await addJob(runner);
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(store().safetyChecks()).toEqual([]);
    expect(existsSync(join(state, 'verdicts.log'))).toBe(false);
  });

  it('a check with no figures stores null, never 0', async () => {
    const runner = await startRunner(
      {
        understand: [{ write: BRIEF_NO }],
        build: [{ permission: { tool: 'Bash', input: { command: 'rm -rf build' } }, write: { 'greet.txt': 'hello' } }],
        review: [{ write: findings(0) }],
      },
      { assessApprovals: true, env: { FAKE_VERDICT: SAFE_LOCAL, FAKE_VERDICT_COST: 'NaN' } },
    );
    await addJob(runner);
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(store().safetyChecks()).toMatchObject([{ verdict: 'allow-local', costUsd: null }]);
  });
});
