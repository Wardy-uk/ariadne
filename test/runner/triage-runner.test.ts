// A triage job through the real Runner with the fake claude: one understand step in a plain folder, no worktree, no branch,
// ending in one verdict (or a stop saying why), and nothing sent anywhere.

import { execFileSync } from '../helpers/proc.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Job, isAnswered, isHandedOff, isTriaged, waitsOnYou } from '../../src/core/job.js';
import { absoluteRulePath } from '../../src/runner/permissions.js';
import { Runner, type RunnerOptions } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';

vi.setConfig({ testTimeout: 30_000 });

const FAKE = resolve('test/runner/fake-claude.mjs');
const HOOK = resolve('hook/permission-request.mjs');
const SAFE_REMOVE = resolve('test/runner/fake-safe-remove.mjs');

let root: string;
let repo: string;
let state: string;
let stores: Store[];
let runners: Runner[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-triage-'));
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
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [repo]: { name: 'scratch' } }));
  stores = [];
  runners = [];
});

afterEach(() => {
  for (const r of runners) r.stop();
  for (const s of stores) s.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function startRunner(script: Record<string, object[]>): Promise<Runner> {
  const store = new Store(join(root, 'jobs.sqlite'));
  stores.push(store);
  const options: RunnerOptions = {
    store,
    dataDir: join(root, 'data'),
    claude: { file: process.execPath, args: [FAKE] },
    hookScript: HOOK,
    safeRemove: SAFE_REMOVE,
    approvalTimeoutMs: 60_000,
    env: { ...process.env, FAKE_STATE: state, FAKE_SCRIPT: JSON.stringify(script) },
  };
  const runner = new Runner(options);
  runners.push(runner);
  await runner.start();
  return runner;
}

const jobOf = (): Job => (stores[stores.length - 1] as Store).getJob('job-1') as Job;
async function until(what: string, ok: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}. Job: ${JSON.stringify(jobOf())}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

interface LoggedRun {
  step: string;
  prompt: string;
  cwd: string;
  settings: string;
  message?: string;
  decision?: unknown;
}
const runsOf = (step: string): LoggedRun[] => {
  const file = join(state, 'runs.log');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as LoggedRun)
    .filter((r) => r.step === step && r.message === undefined && r.decision === undefined);
};
const settingsOf = (run: LoggedRun | undefined) =>
  JSON.parse(readFileSync(run?.settings ?? '', 'utf8')) as { permissions: { allow: string[]; ask: string[]; deny: string[] } };

const addTriage = (r: Runner) => r.add({ id: 'job-1', request: 'Triage ND-7', kind: 'triage', ticketKey: 'ND-7', repoPath: '', baseBranch: '' });

const EVIDENCE = '\n## Evidence\n\n- ND-7: the customer lists the missing row\n';
const GOOD = `Verdict: code fix\nConfidence: high\nCheap check: none\nNext step: Hand it to the dev team.\nSummary: The export drops the last row.\n${EVIDENCE}`;
const verdict = (text: string) => ({ write: { '.work-loop/verdict.md': text } });

describe('a triage job (checks 2, 5, 6 and 7)', () => {
  it('runs understand alone in a plain folder, with a prompt that names the ticket, the six verdicts and the cheap checks, and ends in Done', async () => {
    const runner = await startRunner({ understand: [verdict(GOOD)] });
    await addTriage(runner);
    await until('the triage to end', () => jobOf().stage === 'done');

    const job = jobOf();
    expect(job.outcome).toMatchObject({ kind: 'verdict', verdict: { verdict: 'code-fix', confidence: 'high', nextStep: 'Hand it to the dev team.' } });
    expect(isTriaged(job)).toBe(true);
    expect(isAnswered(job)).toBe(false);
    expect(isHandedOff(job)).toBe(false);
    expect(job.closed).toBeNull();
    expect(job.stopped).toBeNull();
    expect(waitsOnYou(job)).toBe(false);
    // No Jira write at all: no claim, no comment, nothing to approve.
    expect(job.jiraWrites).toEqual([]);

    // Understand only: no plan, build, review or open-pr ran.
    for (const step of ['plan', 'build', 'review', 'fix', 'recheck', 'open-pr']) expect(runsOf(step)).toEqual([]);
    expect(runsOf('understand')).toHaveLength(1);

    // A folder of its own under the work root, not a worktree, with no branch and no PR.
    const run = runsOf('understand')[0] as LoggedRun;
    expect(run.cwd.replace(/\\/g, '/')).toContain('/work/triage/job-1');
    expect(existsSync(join(run.cwd, '.git'))).toBe(false);
    const w = (stores[0] as Store).getWorkspace('job-1');
    expect(w?.branch).toBe('');
    expect(job.prUrl).toBeFalsy();
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo }).toString();
    expect(git('worktree', 'list').trim().split('\n')).toHaveLength(1);
    expect(git('branch', '--list', 'work-loop/*').trim()).toBe('');
    expect(git('status', '--porcelain').trim()).toBe('');

    // The prompt.
    expect(run.prompt).toContain('/work-loop:understand');
    expect(run.prompt).toContain('This job is a triage of ND-7 alone');
    expect(run.prompt).toContain('Change nothing and send nothing');
    for (const v of ['close', 'reply', 'support fix', 'code fix', 'escalate', 'need information']) expect(run.prompt).toContain(v);
    expect(run.prompt).toMatch(/cheap checks first[\s\S]*already fixed, duplicate, linked cluster, waiting on someone/);
    expect(run.prompt).toContain('verdict.md');
    // It searches the known repos read-only, as an investigation does.
    expect(run.prompt).toContain(`scratch (${repo})`);
  });

  it("gets an investigation's read-only rules: reads the known repos, edits none, and any command asks", async () => {
    const runner = await startRunner({ understand: [verdict(GOOD)] });
    await addTriage(runner);
    await until('the triage to end', () => jobOf().stage === 'done');
    const rules = settingsOf(runsOf('understand')[0]).permissions;
    const repoRule = `${absoluteRulePath(repo)}/**`;
    expect(rules.allow).toContain(`Read(${repoRule})`);
    expect(rules.deny).toContain(`Edit(${repoRule})`);
    // No blanket Bash: a write through the shell raises a card; it is never allowed outright.
    expect(rules.allow).not.toContain('Bash');
    expect(rules.allow.filter((r) => r.startsWith('Bash(') && /(>|tee|rm |git push|twg|gh )/.test(r))).toEqual([]);
    expect(rules.allow.filter((r) => /^(Edit|Write)/.test(r) && !r.includes('.work-loop') && !r.includes('triage'))).toEqual([]);
  });

  it('an unusable verdict stops the job with why, and Resume runs understand again', async () => {
    const runner = await startRunner({ understand: [verdict(GOOD.replace('code fix', 'maybe')), verdict(GOOD)] });
    await addTriage(runner);
    await until('the stop', () => jobOf().stopped !== null);
    expect(jobOf().stopped?.reason).toBe('verdict.md: "maybe" is not a verdict (close, reply, support fix, code fix, escalate, need information)');
    expect(jobOf().stage).not.toBe('done');
    expect(runner.dispatch('job-1', { type: 'Resume' })).toBeNull();
    await until('the triage to end', () => jobOf().stage === 'done');
    expect(jobOf().outcome?.kind).toBe('verdict');
    expect(runsOf('understand')).toHaveLength(2);
  });

  it('a verdict beside finding.md stops "exactly one"', async () => {
    const both = { write: { '.work-loop/verdict.md': GOOD, '.work-loop/finding.md': 'Summary: an answer\n' } };
    const runner = await startRunner({ understand: [both] });
    await addTriage(runner);
    await until('the stop', () => jobOf().stopped !== null);
    expect(jobOf().stopped?.reason).toBe('triage must end with exactly one verdict.md (it also wrote finding.md)');
  });

  it('no verdict.md at all stops saying so', async () => {
    const runner = await startRunner({ understand: [{ write: { '.work-loop/notes.md': 'nothing useful\n' } }] });
    await addTriage(runner);
    await until('the stop', () => jobOf().stopped !== null);
    expect(jobOf().stopped?.reason).toBe('the triage ended without verdict.md');
  });

  it('stop.md closes it', async () => {
    const runner = await startRunner({ understand: [{ write: { '.work-loop/stop.md': 'Told to stop.' } }] });
    await addTriage(runner);
    await until('the job to close', () => jobOf().closed !== null);
    expect(jobOf().closed?.reason).toBe('understand stopped it: Told to stop.');
  });

  it('question.md raises the question card', async () => {
    const runner = await startRunner({ understand: [{ ask: 'Which of the two tickets is meant?' }] });
    await addTriage(runner);
    await until('the question', () => jobOf().waiting?.kind === 'question');
    expect(jobOf().waiting).toMatchObject({ kind: 'question', text: 'Which of the two tickets is meant?' });
    expect(waitsOnYou(jobOf())).toBe(true);
  });

  it('a draft reply is only text on the job: no card, no Jira write, and Clear leaves the folder as its record', async () => {
    const support = `Verdict: support fix\nConfidence: low\nCheap check: none\nNext step: Run the steps.\nSummary: A re-run fixes it.\n${EVIDENCE}\n## Steps\n\n1. Re-run it.\n\n## Check it worked\n\nThe row is back.\n\n## Draft reply\n\nHello, we re-ran it.\n`;
    const runner = await startRunner({ understand: [verdict(support)] });
    await addTriage(runner);
    await until('the triage to end', () => jobOf().stage === 'done');
    expect(jobOf().outcome).toMatchObject({ kind: 'verdict', verdict: { draftReply: 'Hello, we re-ran it.', steps: ['Re-run it.'], check: 'The row is back.' } });
    expect(jobOf().jiraWrites).toEqual([]);
    expect(runner.dispatch('job-1', { type: 'Clear' })).toBeNull();
    await runner.settled('job-1');
    expect(existsSync(join(runsOf('understand')[0]?.cwd ?? '', '.work-loop', 'verdict.md'))).toBe(true);
  });
});
