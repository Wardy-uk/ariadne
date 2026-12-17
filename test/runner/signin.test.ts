// A lapsed sign-in found by a failing step or Jira call, end to end against a scratch repo with fake-claude.mjs: the
// job shows the sign-in-again card and carries on by itself once the tool reports signed in (checks 7, 8, 9 and 12).
// twg and gh are faked through Exec; no real tool is run and nothing is signed out.

import { execFileSync } from '../helpers/proc.mjs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { boardOf, waitItems, waitLabel } from '../../src/app/board.js';
import { type Job, waitsOnYou } from '../../src/core/job.js';
import type { SignInTool } from '../../src/core/signin.js';
import type { ClaudeCommand } from '../../src/runner/claude.js';
import { type Exec, exec as realExec } from '../../src/runner/exec.js';
import { Runner, type RunnerOptions } from '../../src/runner/runner.js';
import { probeSignIn } from '../../src/runner/setup.js';
import { Store } from '../../src/store/store.js';

// Each step spawns node a few times: slow on Windows.
vi.setConfig({ testTimeout: 30_000 });

const FAKE = resolve('test/runner/fake-claude.mjs');
const HOOK = resolve('hook/permission-request.mjs');
const SAFE_REMOVE = resolve('test/runner/fake-safe-remove.mjs');
const FAKE_CLAUDE: ClaudeCommand = { file: process.execPath, args: [FAKE] };

let root: string;
let repo: string;
let state: string;
let stores: Store[];
let runners: Runner[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-signin-'));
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

async function startRunner(script: Record<string, object[]>, extra: Partial<RunnerOptions> = {}): Promise<Runner> {
  const store = new Store(join(root, 'jobs.sqlite'));
  stores.push(store);
  const runner = new Runner({
    store,
    dataDir: join(root, 'data'),
    claude: FAKE_CLAUDE,
    hookScript: HOOK,
    safeRemove: SAFE_REMOVE,
    approvalTimeoutMs: 60_000,
    ...extra,
    env: { ...process.env, FAKE_STATE: state, FAKE_SCRIPT: JSON.stringify(script) },
  });
  runners.push(runner);
  await runner.start();
  return runner;
}

function jobOf(): Job {
  return (stores[stores.length - 1] as Store).getJob('job-1') as Job;
}

async function until(what: string, ok: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}. Job: ${JSON.stringify(jobOf())}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const runsOf = (step: string): unknown[] => {
  const file = join(state, 'runs.log');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { step: string; message?: string; decision?: unknown })
    .filter((r) => r.step === step && r.message === undefined && r.decision === undefined);
};

const BRIEF_NO = { '.work-loop/brief.md': 'Visible change: no', '.work-loop/done-when.md': 'greet.txt says hello.\n' };
const addJob = (r: Runner) => r.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo });
const signIn = (how: string): void => writeFileSync(join(state, 'auth'), how);

/** The card on the board and in Waiting on you, as the window shows it. */
function shown(job: Job): { wait: string | null; strip: string[] } {
  const board = boardOf([job], Date.now());
  const card = board.columns.flatMap((c) => c.cards).find((c) => c.id === job.id);
  return { wait: card?.wait ?? null, strip: (board.waiting[0]?.items ?? []).map(waitLabel) };
}

describe('claude signed out on a step (check 7)', () => {
  it('shows "claude is signed out: sign in again", waits on Nick, and the step carries on once claude is signed in', async () => {
    signIn('signed-out');
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }] });
    await addJob(runner);
    await until('the hold', () => (jobOf().signIn ?? []).length > 0);
    const held = jobOf();
    expect(held.signIn).toEqual([{ tool: 'claude', missing: false }]);
    expect(waitsOnYou(held)).toBe(true);
    expect(waitItems(held).map((i) => i.kind)).toEqual(['sign-in']);
    expect(shown(held)).toEqual({ wait: 'claude is signed out: sign in again', strip: ['claude is signed out: sign in again'] });
    expect(runsOf('understand')).toEqual([]);
    expect(runner.heldOn()).toEqual(['claude']);

    // Setup's check finds claude signed in again and tells the runner.
    signIn('claude.ai');
    expect(runner.signedIn('claude')).toBe(1);
    await until('understand to run', () => runsOf('understand').length === 1);
    await until('the build after it', () => jobOf().step === 'build' || jobOf().step === 'review');
    expect(jobOf().signIn).toEqual([]);
    expect(runner.heldOn()).toEqual([]);
  });

  it('a step that fails while claude still says signed in stays an ordinary failure', async () => {
    const runner = await startRunner({ understand: [{ fail: 'something broke' }] });
    await addJob(runner);
    await until('the stop', () => jobOf().stopped !== null);
    expect(jobOf().signIn).toEqual([]);
  });
});

describe('no claude at startup (check 12)', () => {
  it('starts anyway, refuses the step in words, and runs it once claude is there', async () => {
    let claude: ClaudeCommand | null = null;
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }] }, { claude: () => claude });
    await addJob(runner);
    await until('the hold', () => (jobOf().signIn ?? []).length > 0);
    expect(jobOf().signIn).toEqual([{ tool: 'claude', missing: true }]);
    expect(jobOf().stopped?.reason).toContain("claude isn't installed");
    expect(shown(jobOf()).wait).toBe("claude isn't installed: install it");

    claude = FAKE_CLAUDE;
    expect(runner.signedIn('claude')).toBe(1);
    await until('understand to run', () => runsOf('understand').length === 1);
  });
});

/** Fake twg for a ticket job: every command fails while signed out; signed in, it reads as in runner.test.ts. */
function twgFake(signedIn: () => boolean): Exec {
  return async (file, args, opts) => {
    if (file !== 'twg') return realExec(file, args, opts);
    if (!signedIn()) return { code: 1, stdout: '', stderr: 'Error: not authenticated' };
    const command = args.slice(0, args.findIndex((a) => a.startsWith('-'))).join(' ');
    if (command === 'user get') return { code: 0, stdout: JSON.stringify({ data: { accountId: 'acc-1', name: 'A Pilot' } }), stderr: '' };
    const issue = { key: 'ND-7', status: { name: 'To Do' }, assignee: null, issuelinks: [] };
    return { code: 0, stdout: JSON.stringify({ data: command.startsWith('jira workitem get') ? [issue] : {} }), stderr: '' };
  };
}

/** Setup's probe, as main.ts passes it, over the same fake. */
const probeWith =
  (exec: Exec) =>
  (tool: SignInTool): ReturnType<typeof probeSignIn> =>
    probeSignIn(tool, { exec, env: {}, claude: null, repos: [], now: new Date().toISOString() });

describe('Jira with twg signed out (check 8)', () => {
  it('a failed read shows the card, and reads again by itself after sign-in', async () => {
    let twgIn = false;
    const exec = twgFake(() => twgIn);
    const runner = await startRunner({ understand: [{ sleepMs: 60_000 }] }, { exec, signInProbe: probeWith(exec) });
    await runner.add({ id: 'job-1', request: 'Read ND-7, find the problem and fix it', kind: 'ticket', ticketKey: 'ND-7', repoPath: repo });
    await until('the hold', () => (jobOf().signIn ?? []).length > 0);
    expect(jobOf().signIn).toEqual([{ tool: 'twg', missing: false }]);
    expect(jobOf().jiraWrites[0]).toMatchObject({ kind: 'read', state: 'failed' });
    expect(shown(jobOf()).strip).toContain('twg is signed out: sign in again');

    twgIn = true;
    expect(runner.signedIn('twg')).toBe(1);
    await until('the claim drafted', () => jobOf().jiraWrites.some((w) => w.id === 'claim-1'));
    expect(jobOf().signIn).toEqual([]);
    // Drafted, not written: each still waits for its approval.
    expect(jobOf().jiraWrites.every((w) => w.state === 'proposed')).toBe(true);
  });

  it('a failure while twg still says signed in stays an ordinary failure', async () => {
    const exec: Exec = async (file, args, opts) => {
      if (file !== 'twg') return realExec(file, args, opts);
      return { code: 1, stdout: '', stderr: 'Jira is down' };
    };
    const runner = await startRunner({ understand: [{ sleepMs: 60_000 }] }, { exec, signInProbe: async () => 'ok' });
    await runner.add({ id: 'job-1', request: 'Read ND-7, find the problem and fix it', kind: 'ticket', ticketKey: 'ND-7', repoPath: repo });
    await until('the read to fail', () => jobOf().jiraWrites[0]?.state === 'failed');
    expect(jobOf().signIn).toEqual([]);
  });
});

describe('gh signed out on open-pr (check 9)', () => {
  it('shows "gh is signed out: sign in again", and opens the PR by itself after sign-in', async () => {
    let ghIn = false;
    const exec: Exec = async (file, args, opts) => {
      if (file === 'git' && args.join(' ') === 'remote get-url origin') return { code: 0, stdout: 'https://github.com/example/repo.git\n', stderr: '' };
      if (file === 'gh' && args[0] === '--version') return { code: 0, stdout: 'gh version 2.106.1', stderr: '' };
      if (file === 'gh' && args[0] === 'auth' && args[1] === 'status') return { code: ghIn ? 0 : 1, stdout: '', stderr: '' };
      if (file === 'gh' && !ghIn) return { code: 1, stdout: '', stderr: 'To get started with GitHub CLI, please run: gh auth login' };
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'create') return { code: 0, stdout: 'https://github.com/example/repo/pull/1\n', stderr: '' };
      if (file === 'gh') return { code: 0, stdout: '[]', stderr: '' };
      return realExec(file, args, opts);
    };
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [repo]: { protectTrunk: false, askOnStartup: false } }));
    const runner = await startRunner(
      { understand: [{ write: BRIEF_NO }], build: [{ write: { 'greet.txt': 'hello' } }], review: [{ write: { '.work-loop/findings.md': 'Open findings: 0\n' } }] },
      { exec, signInProbe: probeWith(exec) },
    );
    await addJob(runner);
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(runner.dispatch('job-1', { type: 'OpenPrApproved' })).toBeNull();
    await until('the hold', () => (jobOf().signIn ?? []).length > 0);
    expect(jobOf().signIn).toEqual([{ tool: 'gh', missing: false }]);
    expect(jobOf().stopped?.reason).toContain('gh is signed out: sign in again');
    expect(shown(jobOf()).wait).toBe('gh is signed out: sign in again');

    ghIn = true;
    expect(runner.signedIn('gh')).toBe(1);
    await until('the PR', () => jobOf().prUrl !== null);
    expect(jobOf().prUrl).toBe('https://github.com/example/repo/pull/1');
    expect(jobOf().signIn).toEqual([]);
  });
});
