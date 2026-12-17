// Mirrors through the runner, with git and gh faked: a branch push goes to the PR remote and then each mirror; a failed
// mirror leaves the job going with a card and Retry; a merge seen on the PR remote moves each mirror's trunk forward and
// never forces a diverged one; and a repo with no mirrors makes the same git calls it always made.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Job, createJob, mirrorIssuesOf, waitsOnYou } from '../../src/core/job.js';
import { waitItems, waitLabel } from '../../src/app/board.js';
import type { Exec, ExecResult } from '../../src/runner/exec.js';
import { Runner, type RunnerOptions } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';
import { type World, fakeGit, sha, world } from '../helpers/fake-git.js';

vi.setConfig({ testTimeout: 30_000 });

const PR = 'https://github.com/Wardy-uk/nova/pull/7';
const AT = '2026-12-17T10:00:00.000Z';
const BRANCH = 'work-loop/job-1';

let root: string;
let repo: string;
let stores: Store[];
let runners: Runner[];
let notes: string[];
let w: World;
/** Every program the runner ran. */
let calls: { file: string; args: string[] }[];
/** The PR remote's own push, and gh's PR creation: what they answer. */
let prPush: ExecResult;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-mirror-runner-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  mkdirSync(join(root, 'wt'));
  stores = [];
  runners = [];
  notes = [];
  calls = [];
  w = world({ origin: { main: sha(3) }, gh: { main: sha(2) }, bb: { main: sha(2) } });
  prPush = { code: 0, stdout: '', stderr: '' };
});

afterEach(() => {
  for (const r of runners) r.stop();
  for (const s of stores) s.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** The fake git of the helper for the mirrors' calls, and answers for everything else the PR steps run. */
function makeExec(): Exec {
  const mirrorGit = fakeGit(w).exec;
  return async (file, args, opts) => {
    calls.push({ file, args });
    const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
    if (file === 'git' && args[0] === 'remote' && args[1] === 'get-url' && args[2] === 'origin') return ok('https://github.com/Wardy-uk/nova.git\n');
    if (file === 'git' && args[0] === 'add') return ok();
    if (file === 'git' && args[0] === 'status') return ok('');
    if (file === 'git' && args[0] === 'push' && args[1] === '-u') return prPush;
    if (file === 'gh' && args[1] === 'create') return ok(`${PR}\n`);
    if (file === 'git') return mirrorGit(file, args, opts);
    // Jira and anything else: not faked, so it fails, and no test reaches the real thing.
    return { code: 1, stdout: '', stderr: `${file} is not faked here` };
  };
}

function repoSettings(config: object): void {
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [repo]: config }));
}

function seed(over: Partial<Job> = {}): void {
  const s = new Store(join(root, 'jobs.sqlite'));
  s.saveJob({
    ...createJob({ id: 'job-1', request: 'Read ND-7 and fix it', kind: 'ticket', ticketKey: 'ND-7', repoPath: repo, baseBranch: 'main' }, AT),
    ...over,
  });
  s.saveWorkspace({ jobId: 'job-1', worktree: join(root, 'wt'), branch: BRANCH, baseBranch: 'main', baseCommit: 'abc' });
  s.close();
}
const atReview = (): Partial<Job> => ({ stage: 'review', waiting: { kind: 'open-pr' } });
const atPr = (over: Partial<Job> = {}): Partial<Job> => ({ stage: 'pr', prUrl: PR, prOpenedAt: AT, ...over });

async function start(): Promise<Runner> {
  const store = new Store(join(root, 'jobs.sqlite'));
  stores.push(store);
  const runner = new Runner({
    store,
    dataDir: join(root, 'data'),
    claude: { file: process.execPath, args: [resolve('test/runner/fake-claude.mjs')] },
    hookScript: resolve('hook/permission-request.mjs'),
    safeRemove: resolve('test/runner/fake-safe-remove.mjs'),
    approvalTimeoutMs: 60_000,
    exec: makeExec(),
    notify: (_id, text) => notes.push(text),
    mergeShaRetryMs: 10,
    prWatchEveryMs: 3_600_000,
  } satisfies RunnerOptions);
  runners.push(runner);
  await runner.start();
  return runner;
}

const job = (): Job => (stores[stores.length - 1] as Store).getJob('job-1') as Job;

async function until(what: string, ok: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}. Job: ${JSON.stringify(job())}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const gitLines = (): string[] => calls.filter((c) => c.file === 'git').map((c) => c.args.join(' '));
const pushes = (): string[] => gitLines().filter((l) => l.startsWith('push '));
const mirrorPush = (remote: string): string => `push ${remote} refs/heads/${BRANCH}:refs/heads/${BRANCH}`;

/** Open the PR: Nick's Yes on the open-pr card, then wait for the step to end at the PR. */
async function openThePr(runner: Runner): Promise<void> {
  expect(runner.dispatch('job-1', { type: 'OpenPrApproved' })).toBeNull();
  await until('the PR opened', () => job().stage === 'pr' && job().step === null);
}

describe('a branch push', () => {
  it('with no mirrors runs exactly the git calls it always did, and raises no issue', async () => {
    repoSettings({ name: 'nova' });
    seed(atReview());
    const runner = await start();
    await openThePr(runner);
    expect(job().prUrl).toBe(PR);
    const noMirrors = gitLines();
    expect(pushes()).toEqual([`push -u origin ${BRANCH}`]);
    expect(mirrorIssuesOf(job())).toEqual([]);

    // The same repo with `mirrors: []` is the same.
    for (const r of runners) r.stop();
    for (const s of stores) s.close();
    stores = [];
    runners = [];
    calls = [];
    rmSync(join(root, 'jobs.sqlite'), { force: true });
    repoSettings({ name: 'nova', mirrors: [] });
    seed(atReview());
    await openThePr(await start());
    expect(gitLines()).toEqual(noMirrors);
  });

  it('goes to the PR remote and then each mirror, each apart, and the job has no issue when all work', async () => {
    repoSettings({ name: 'nova', mirrors: ['gh', 'bb'] });
    seed(atReview());
    await openThePr(await start());
    expect(pushes()).toEqual([`push -u origin ${BRANCH}`, mirrorPush('gh'), mirrorPush('bb')]);
    expect(w.remotes.gh?.[BRANCH]).toBeDefined();
    expect(w.remotes.bb?.[BRANCH]).toBeDefined();
    expect(mirrorIssuesOf(job())).toEqual([]);
    // (The job may still wait on its Jira read, which twg here can't answer: only a mirror card is in question.)
    expect(waitItems(job()).some((i) => i.kind === 'mirror')).toBe(false);
    expect(notes.filter((n) => n.startsWith('mirrored to'))).toEqual(['mirrored to gh', 'mirrored to bb']);
  });

  it("a failed mirror doesn't fail the step: the PR is opened, the job goes on, and a card says why, with Retry", async () => {
    repoSettings({ name: 'nova', mirrors: ['gh', 'bb'] });
    w.failPush.gh = "fatal: unable to access 'https://github.com/o/nova.git/': Could not resolve host: github.com";
    seed(atReview());
    await openThePr(await start());
    expect(job()).toMatchObject({ stage: 'pr', prUrl: PR, stopped: null });
    // bb was still tried after gh failed.
    expect(pushes()).toEqual([`push -u origin ${BRANCH}`, mirrorPush('gh'), mirrorPush('bb')]);
    expect(job().mirrorIssues).toEqual([{ remote: 'gh', kind: 'push', why: "unable to access 'https://github.com/o/nova.git/': Could not resolve host: github.com", branch: BRANCH }]);
    expect(waitsOnYou(job())).toBe(true);
    const items = waitItems(job());
    expect(items.map((i) => i.kind)).toContain('mirror');
    const mirror = items.find((i) => i.kind === 'mirror');
    expect(mirror && waitLabel(mirror)).toBe("Mirror to gh failed: unable to access 'https://github.com/o/nova.git/': Could not resolve host: github.com");
  });

  it('Retry pushes that one mirror again: on success the card goes; on failure it stays with the new reason', async () => {
    repoSettings({ name: 'nova', mirrors: ['gh', 'bb'] });
    w.failPush.gh = 'fatal: unable to access: Could not resolve host: github.com';
    seed(atReview());
    const runner = await start();
    await openThePr(runner);
    calls = [];

    // Still down: the retry fails, and says why afresh.
    w.failPush.gh = 'fatal: unable to access: Connection timed out';
    expect(runner.dispatch('job-1', { type: 'MirrorRetry', remote: 'gh', kind: 'push' })).toBeNull();
    await until('the retry failed', () => mirrorIssuesOf(job())[0]?.why === 'unable to access: Connection timed out');
    expect(pushes()).toEqual([mirrorPush('gh')]);

    // Back up: it goes, and the card is gone.
    delete w.failPush.gh;
    calls = [];
    expect(runner.dispatch('job-1', { type: 'MirrorRetry', remote: 'gh', kind: 'push' })).toBeNull();
    await until('the card is gone', () => mirrorIssuesOf(job()).length === 0);
    expect(pushes()).toEqual([mirrorPush('gh')]);
    // (The job may still wait on its Jira read, which twg here can't answer: only a mirror card is in question.)
    expect(waitItems(job()).some((i) => i.kind === 'mirror')).toBe(false);
  });

  it('Dismiss takes the card away and pushes nothing', async () => {
    repoSettings({ name: 'nova', mirrors: ['gh'] });
    w.failPush.gh = 'fatal: nope';
    seed(atReview());
    const runner = await start();
    await openThePr(runner);
    calls = [];
    expect(runner.dispatch('job-1', { type: 'MirrorDismiss', remote: 'gh', kind: 'push' })).toBeNull();
    expect(mirrorIssuesOf(job())).toEqual([]);
    expect(pushes()).toEqual([]);
  });

  it("when the PR remote's own push fails the step fails as before and no mirror is tried", async () => {
    repoSettings({ name: 'nova', mirrors: ['gh'] });
    prPush = { code: 1, stdout: '', stderr: 'fatal: remote rejected' };
    seed(atReview());
    const runner = await start();
    expect(runner.dispatch('job-1', { type: 'OpenPrApproved' })).toBeNull();
    await until('the step stopped', () => job().stopped !== null);
    expect(job().stopped?.reason).toContain('remote rejected');
    expect(pushes()).toEqual([`push -u origin ${BRANCH}`]);
    expect(mirrorIssuesOf(job())).toEqual([]);
  });

  it('a mirrors setting that does not read stops the step before anything is pushed, naming it', async () => {
    repoSettings({ name: 'nova', mirrors: ['origin'] });
    seed(atReview());
    const runner = await start();
    expect(runner.dispatch('job-1', { type: 'OpenPrApproved' })).toBeNull();
    await until('the step stopped', () => job().stopped !== null);
    expect(job().stopped?.reason).toContain('mirrors in repos.json');
    expect(pushes()).toEqual([]);
  });
});

describe('the trunk after a merge', () => {
  it("fast-forwards each mirror's trunk to the PR remote's: one plain push per mirror, `<sha>:refs/heads/main`", async () => {
    repoSettings({ name: 'nova', mirrors: ['gh', 'bb'] });
    seed(atPr());
    const runner = await start();
    expect(runner.dispatch('job-1', { type: 'PrMerged', sha: sha(3) })).toBeNull();
    await until('the mirrors followed', () => w.remotes.gh?.main === sha(3) && w.remotes.bb?.main === sha(3));
    expect(pushes()).toEqual([`push gh ${sha(3)}:refs/heads/main`, `push bb ${sha(3)}:refs/heads/main`]);
    expect(mirrorIssuesOf(job())).toEqual([]);
    expect(job().stage).toBe('done');
    await until('the note', () => notes.some((n) => n === 'mirrored main to bb'));
  });

  it('a mirror already at that commit gets no push', async () => {
    repoSettings({ name: 'nova', mirrors: ['gh'] });
    w.remotes.gh = { main: sha(3) };
    seed(atPr());
    const runner = await start();
    expect(runner.dispatch('job-1', { type: 'PrMerged', sha: sha(3) })).toBeNull();
    await until('the follow ran', () => gitLines().some((l) => l.includes('merge-base') || l === 'rev-parse refs/remotes/gh/main'));
    await new Promise((r) => setTimeout(r, 100));
    expect(pushes()).toEqual([]);
    expect(mirrorIssuesOf(job())).toEqual([]);
  });

  it("a mirror whose trunk has diverged is refused with a card and never forced; the other mirror still follows", async () => {
    repoSettings({ name: 'nova', mirrors: ['gh', 'bb'] });
    w.remotes.gh = { main: sha(4) };
    seed(atPr());
    const runner = await start();
    expect(runner.dispatch('job-1', { type: 'PrMerged', sha: sha(3) })).toBeNull();
    await until('the card', () => mirrorIssuesOf(job()).length === 1 && w.remotes.bb?.main === sha(3));
    expect(pushes()).toEqual([`push bb ${sha(3)}:refs/heads/main`]);
    expect(w.remotes.gh?.main).toBe(sha(4));
    const [issue] = mirrorIssuesOf(job());
    expect(issue).toMatchObject({ remote: 'gh', kind: 'diverged' });
    expect(issue?.why).toContain('nothing was pushed');
    const item = waitItems(job()).find((i) => i.kind === 'mirror');
    expect(item && waitLabel(item)).toBe("Mirror gh's trunk has diverged: nothing was pushed");
    // Retry is refused for it, Dismiss takes it away.
    expect(runner.dispatch('job-1', { type: 'MirrorRetry', remote: 'gh', kind: 'diverged' })).toContain('diverged');
    expect(runner.dispatch('job-1', { type: 'MirrorDismiss', remote: 'gh', kind: 'diverged' })).toBeNull();
    expect(pushes()).toEqual([`push bb ${sha(3)}:refs/heads/main`]);
  });

  it('a failed trunk push is a trunk card, and Retry pushes it again', async () => {
    repoSettings({ name: 'nova', mirrors: ['gh'] });
    w.failPush.gh = 'remote: error: GH006: Protected branch update failed';
    seed(atPr());
    const runner = await start();
    expect(runner.dispatch('job-1', { type: 'PrMerged', sha: sha(3) })).toBeNull();
    await until('the trunk card', () => mirrorIssuesOf(job())[0]?.kind === 'trunk');
    expect(mirrorIssuesOf(job())[0]?.why).toBe('remote: error: GH006: Protected branch update failed');
    expect(waitsOnYou(job())).toBe(true);

    delete w.failPush.gh;
    expect(runner.dispatch('job-1', { type: 'MirrorRetry', remote: 'gh', kind: 'trunk' })).toBeNull();
    await until('the card is gone', () => mirrorIssuesOf(job()).length === 0 && w.remotes.gh?.main === sha(3));
    expect(pushes().filter((p) => p.startsWith('push gh'))).toEqual([`push gh ${sha(3)}:refs/heads/main`, `push gh ${sha(3)}:refs/heads/main`]);
  });

  it('a repo with no mirrors makes no git call after a merge', async () => {
    repoSettings({ name: 'nova' });
    seed(atPr());
    const runner = await start();
    expect(runner.dispatch('job-1', { type: 'PrMerged', sha: sha(3) })).toBeNull();
    await new Promise((r) => setTimeout(r, 200));
    expect(gitLines().filter((l) => !l.startsWith('remote get-url'))).toEqual([]);
    expect(mirrorIssuesOf(job())).toEqual([]);
  });

  it("a mirrors setting that doesn't read is a card, not silence", async () => {
    repoSettings({ name: 'nova', mirrors: ['--x'] });
    seed(atPr());
    const runner = await start();
    expect(runner.dispatch('job-1', { type: 'PrMerged', sha: sha(3) })).toBeNull();
    await until('the card', () => mirrorIssuesOf(job()).length === 1);
    expect(mirrorIssuesOf(job())[0]?.why).toContain('mirrors in repos.json');
    expect(pushes()).toEqual([]);
  });

  it('a retry for a remote no longer in mirrors is not pushed to', async () => {
    repoSettings({ name: 'nova', mirrors: ['gh'] });
    seed(atPr({ stage: 'done', mirrorIssues: [{ remote: 'gh', kind: 'trunk', why: 'old' }] }));
    const runner = await start();
    repoSettings({ name: 'nova', mirrors: ['bb'] });
    expect(runner.dispatch('job-1', { type: 'MirrorRetry', remote: 'gh', kind: 'trunk' })).toBeNull();
    await until('the new reason', () => mirrorIssuesOf(job())[0]?.why.includes('no longer one of this repo') === true);
    expect(pushes()).toEqual([]);
  });
});

describe('across every git call in this file', () => {
  it('none had a force, a delete, a leading + on a push, or a refspec starting with a colon', async () => {
    repoSettings({ name: 'nova', mirrors: ['gh', 'bb'] });
    w.failPush.bb = 'fatal: nope';
    seed(atReview());
    const runner = await start();
    await openThePr(runner);
    runner.dispatch('job-1', { type: 'MirrorRetry', remote: 'bb', kind: 'push' });
    await new Promise((r) => setTimeout(r, 100));
    expect(pushes().length).toBeGreaterThan(3);
    for (const { args } of calls) {
      for (const arg of args) {
        expect(['--force', '-f', '--force-with-lease', '--delete', '-d']).not.toContain(arg);
        if (args[0] === 'push') {
          expect(arg.startsWith('+')).toBe(false);
          expect(arg.startsWith(':')).toBe(false);
        }
      }
    }
  });
});
