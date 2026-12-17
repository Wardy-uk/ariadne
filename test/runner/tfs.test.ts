// PRs on an on-premises TFS through the runner, end to end against scratch bare repos: the repo's PR remote has a TFS
// URL, which git reaches as a local bare repo through `url.<path>.insteadOf`. No gh, no az, no API: the branch is
// pushed with git, the card opens TFS's create-PR page, and conflicts and the merge are read with git alone.

import { execFileSync } from '../helpers/proc.mjs';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mergeViewOf, prViewOf } from '../../src/app/board.js';
import { PrLine } from '../../src/app/renderer/PrLine.js';
import { type Job, createJob } from '../../src/core/job.js';
import { type Exec, exec as realExec } from '../../src/runner/exec.js';
import { tfsMergeOf } from '../../src/runner/pr.js';
import { Runner } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';

// Each step spawns node and git many times: slow on Windows.
vi.setConfig({ testTimeout: 60_000 });

const FAKE = resolve('test/runner/fake-claude.mjs');
const HOOK = resolve('hook/permission-request.mjs');
const SAFE_REMOVE = resolve('test/runner/fake-safe-remove.mjs');
const TFS_URL = 'https://nickw@tfs.example.com/Coll/Proj/_git/Repo';
const BRANCH = 'work-loop/job-1';
const LINK = 'https://tfs.example.com/Coll/Proj/_git/Repo/pullrequestcreate?sourceRef=work-loop%2Fjob-1&targetRef=main';

let root: string;
let repo: string;
let state: string;
let worktree: string;
/** main as it was pushed to origin (and first to the TFS repo). */
let trunkCommit: string;
let stores: Store[];
let runners: Runner[];
let calls: string[][];

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd }).toString().trim();
const bare = (name: string): string => join(root, `${name}.git`).replace(/\\/g, '/');
const branchOn = (name: string): boolean => git(root, 'ls-remote', '--heads', bare(name), BRANCH) !== '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-tfs-'));
  repo = join(root, 'repo');
  state = join(root, 'fake');
  worktree = join(root, 'data', 'work', 'jobs', 'job-1');
  mkdirSync(repo);
  mkdirSync(state);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'Test');
  // No credential helper at all, so open-pr's `git credential fill` never reaches a real login on this machine.
  git(repo, 'config', 'credential.helper', '');
  writeFileSync(join(repo, 'README.md'), 'scratch\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'start');
  for (const name of ['origin', 'tfs', 'gh']) git(root, 'init', '-q', '--bare', '-b', 'main', bare(name));
  git(repo, 'remote', 'add', 'origin', bare('origin'));
  git(repo, 'push', '-q', 'origin', 'main');
  trunkCommit = git(repo, 'rev-parse', 'HEAD');
  stores = [];
  runners = [];
  calls = [];
});

afterEach(() => {
  for (const r of runners) r.stop();
  for (const s of stores) s.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/**
 * Points remote `name` at the TFS URL (adding it, or changing origin's), which git reaches as the local tfs.git, then
 * pushes main there with one more commit than origin has. Returns that TFS trunk commit.
 */
function tfsRemote(name: string): string {
  if (name === 'origin') git(repo, 'remote', 'set-url', 'origin', TFS_URL);
  else git(repo, 'remote', 'add', name, TFS_URL);
  git(repo, 'config', `url.${bare('tfs')}.insteadOf`, TFS_URL);
  git(repo, 'checkout', '-q', '-b', 'tfs-side');
  writeFileSync(join(repo, 'tfs.txt'), 'only on the TFS trunk\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'tfs only');
  git(repo, 'push', '-q', name, 'tfs-side:main');
  const tip = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'main');
  return tip;
}

function repoSettings(config: object): void {
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [repo]: config }));
}

/** Real git; gh and az fail the call (none may run for TFS) unless `gh` answers. */
const execWith =
  (gh?: (args: string[]) => string): Exec =>
  async (file, args, opts) => {
    calls.push([file, ...args]);
    if (file === 'gh' && gh) return { code: 0, stdout: gh(args), stderr: '' };
    if (file === 'gh' || args.includes('az')) return { code: 1, stdout: '', stderr: `not for TFS: ${file} ${args.join(' ')}` };
    return realExec(file, args, opts);
  };
const hostCalls = (): string[][] => calls.filter((c) => c[0] === 'gh' || c.includes('az'));
const pushes = (): string[][] => calls.filter((c) => c[0] === 'git' && c[1] === 'push');

async function startRunner(script: Record<string, object[]>, exec: Exec): Promise<Runner> {
  const store = new Store(join(root, 'jobs.sqlite'));
  stores.push(store);
  const runner = new Runner({
    store,
    dataDir: join(root, 'data'),
    claude: { file: process.execPath, args: [FAKE] },
    hookScript: HOOK,
    safeRemove: SAFE_REMOVE,
    approvalTimeoutMs: 60_000,
    exec,
    env: { ...process.env, FAKE_STATE: state, FAKE_SCRIPT: JSON.stringify(script) },
  });
  runners.push(runner);
  await runner.start();
  return runner;
}

const jobOf = (): Job => (stores[stores.length - 1] as Store).getJob('job-1') as Job;
const workspaceOf = () => (stores[stores.length - 1] as Store).getWorkspace('job-1');

async function until(what: string, ok: () => boolean, ms = 40_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}. Job: ${JSON.stringify(jobOf())}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const DONE_WHEN = { '.work-loop/done-when.md': 'greet.txt says hello.\n' };
const BRIEF_NO = { '.work-loop/brief.md': 'Visible change: no', ...DONE_WHEN };
const FINDINGS = { '.work-loop/findings.md': 'No findings.\n\nOpen findings: 0\n' };
const STEPS = { understand: [{ write: BRIEF_NO }], build: [{ write: { 'greet.txt': 'hello\n' } }], review: [{ write: FINDINGS }] };

/**
 * job-1 seeded with its own worktree on `base`, its branch adding greet.txt and mine.txt: at the open-pr gate, or (with
 * `prUrl`) at its open PR with the branch pushed to `remote`.
 */
function seed(base: string, at: { prUrl: string; remote: string } | null): void {
  mkdirSync(join(root, 'data', 'work', 'jobs'), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, worktree, base);
  appendFileSync(join(repo, '.git', 'info', 'exclude'), '\n/.work-loop/\n');
  mkdirSync(join(worktree, '.work-loop'));
  writeFileSync(join(worktree, '.work-loop', 'done-when.md'), 'greet.txt says hello.\n');
  writeFileSync(join(worktree, 'greet.txt'), 'hello\n');
  writeFileSync(join(worktree, 'mine.txt'), 'only on the job branch\n');
  git(worktree, 'add', '-A');
  git(worktree, 'commit', '-q', '-m', 'greet');
  if (at) git(worktree, 'push', '-q', at.remote, BRANCH);
  const s = new Store(join(root, 'jobs.sqlite'));
  const job = createJob({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo, baseBranch: 'main' }, '2026-12-13T09:00:00.000Z');
  s.saveJob(at ? { ...job, stage: 'pr', prUrl: at.prUrl } : { ...job, stage: 'pr', waiting: { kind: 'open-pr' } });
  s.saveWorkspace({ jobId: 'job-1', worktree, branch: BRANCH, baseBranch: 'main', baseCommit: base });
  s.close();
}

/** Commits on the TFS trunk, through a scratch worktree of the repo: `files`, or a --no-ff merge of the job's branch. Returns the new trunk commit. */
function onTfsTrunk(change: { files: Record<string, string> } | { mergeJobBranch: true }, remote = 'tfs'): string {
  const scratch = join(root, `trunk-${Date.now()}`);
  git(repo, 'fetch', '-q', remote);
  git(repo, 'worktree', 'add', '-q', '--detach', scratch, `${remote}/main`);
  if ('files' in change) {
    for (const [path, text] of Object.entries(change.files)) writeFileSync(join(scratch, path), text);
    git(scratch, 'add', '-A');
    git(scratch, 'commit', '-q', '-m', 'on the TFS trunk');
  } else {
    git(scratch, 'merge', '-q', '--no-ff', '-m', 'Merged PR 12: Add a greeting', BRANCH);
  }
  git(scratch, 'push', '-q', remote, 'HEAD:main');
  return git(scratch, 'rev-parse', 'HEAD');
}

describe('opening the PR on TFS', () => {
  for (const [label, remote] of [
    ['prRemote "tfs", with origin elsewhere (check 4)', 'tfs'],
    ['no prRemote, with origin itself on TFS (check 6)', 'origin'],
  ] as const) {
    it(`${label}: starts from its trunk, pushes the branch there with no gh or az, and keeps the create-PR link and the draft`, async () => {
      const tfsTrunk = tfsRemote(remote);
      repoSettings(remote === 'origin' ? { askOnStartup: false } : { prRemote: remote, askOnStartup: false });
      const runner = await startRunner(STEPS, execWith());
      await runner.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo });
      await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
      // The job's base is the TFS trunk, read from the PR remote, not origin's.
      expect(workspaceOf()?.baseCommit).toBe(tfsTrunk);

      expect(runner.dispatch('job-1', { type: 'OpenPrApproved' })).toBeNull();
      await until('the PR link', () => jobOf().prUrl !== null || jobOf().stopped !== null);
      expect(jobOf()).toMatchObject({ stage: 'pr', step: null, stopped: null, prUrl: LINK });
      expect(jobOf().prDraft?.title).toBe('Add a greeting');
      expect(jobOf().prDraft?.body).toContain('## Done when');
      // With no saved login the app can't make the PR itself: the link and draft stay, with why.
      expect(jobOf().prDraft?.why).toContain('git has no saved login for tfs.example.com');
      expect(pushes()).toEqual([['git', 'push', '-u', remote, BRANCH]]);
      expect(branchOn('tfs')).toBe(true);
      if (remote !== 'origin') expect(branchOn('origin')).toBe(false);
      expect(hostCalls()).toEqual([]);
      // The card: Open the PR in TFS, with the draft, and no Merge (check 5).
      expect(mergeViewOf(jobOf())).toMatchObject({ kind: 'open-in', label: 'Open the PR in TFS', url: LINK, draft: jobOf().prDraft });
      // The draft is saved with the job, so it is there after a restart.
      const again = new Store(join(root, 'jobs.sqlite'));
      stores.push(again);
      expect(again.getJob('job-1')?.prDraft?.title).toBe('Add a greeting');
    });
  }

  for (const bad of ['nope', '--upload-pack=x']) {
    it(`a prRemote of "${bad}" (no remote of the repo, or no plain name) fails open-pr naming it, and nothing is pushed (check 10)`, async () => {
      tfsRemote('tfs');
      repoSettings({ prRemote: bad, askOnStartup: false });
      seed(trunkCommit, null);
      const runner = await startRunner({}, execWith());
      expect(runner.dispatch('job-1', { type: 'OpenPrApproved' })).toBeNull();
      await until('open-pr to stop', () => jobOf().stopped !== null);
      expect(jobOf().stopped?.reason).toContain(bad);
      expect(jobOf().prUrl).toBeNull();
      expect(pushes()).toEqual([]);
      expect(branchOn('tfs') || branchOn('origin')).toBe(false);
    });
  }

  it('a GitHub PR remote other than origin opens the PR with gh as before, pushing to that remote (check 11)', async () => {
    const GH = 'https://github.com/example/repo.git';
    git(repo, 'remote', 'add', 'hub', GH);
    git(repo, 'config', `url.${bare('gh')}.insteadOf`, GH);
    git(repo, 'push', '-q', 'hub', 'main');
    repoSettings({ prRemote: 'hub', askOnStartup: false });
    seed(trunkCommit, null);
    const runner = await startRunner({}, execWith((args) => (args[1] === 'create' ? 'https://github.com/example/repo/pull/3\n' : '{}')));
    expect(runner.dispatch('job-1', { type: 'OpenPrApproved' })).toBeNull();
    await until('the PR link', () => jobOf().prUrl !== null || jobOf().stopped !== null);
    expect(jobOf()).toMatchObject({ prUrl: 'https://github.com/example/repo/pull/3', prDraft: null, stopped: null });
    expect(calls.find((c) => c[0] === 'gh' && c[2] === 'create')).toEqual(expect.arrayContaining(['--head', BRANCH, '--base', 'main']));
    expect(pushes()).toEqual([['git', 'push', '-u', 'hub', BRANCH]]);
    expect(branchOn('gh')).toBe(true);
    expect(branchOn('origin')).toBe(false);
    expect(mergeViewOf(jobOf())?.kind).toBe('merge');
  });
});

describe("a TFS job's PR, read with git alone", () => {
  let tfsTrunk: string;
  beforeEach(() => {
    tfsTrunk = tfsRemote('tfs');
    repoSettings({ prRemote: 'tfs', askOnStartup: false });
    seed(tfsTrunk, { prUrl: LINK, remote: 'tfs' });
  });

  it('a trunk that conflicts reads as conflicts with the files, and the card says "Conflicts with main"; a clean one as mergeable (check 7)', async () => {
    onTfsTrunk({ files: { 'greet.txt': 'hola\n', 'theirs.txt': 'only on main\n' } });
    const runner = await startRunner({}, execWith());
    expect(await runner.readPrMerge('job-1', { force: true })).toBe(true);
    expect(jobOf().prMerge).toMatchObject({ state: 'conflicts', files: ['greet.txt'], pr: 'open', checks: null });
    expect(prViewOf(jobOf())).toMatchObject({ conflict: { trunk: 'main', files: ['greet.txt'] }, bringUpToDate: true });
    const html = renderToStaticMarkup(createElement(PrLine, { job: jobOf() }));
    expect(html).toContain('Conflicts with main');
    expect(html).toContain('>Bring up to date</button>');
    // The trunk fetched from the PR remote, never origin.
    expect(calls).toContainEqual(['git', 'fetch', 'tfs', '+refs/heads/main:refs/remotes/tfs/main']);
    expect(hostCalls()).toEqual([]);
    expect(pushes()).toEqual([]);
  });

  it('a trunk that merges cleanly reads as mergeable (check 7)', async () => {
    onTfsTrunk({ files: { 'theirs.txt': 'only on main\n' } });
    const runner = await startRunner({}, execWith());
    expect(await runner.readPrMerge('job-1', { force: true })).toBe(true);
    expect(jobOf().prMerge).toMatchObject({ state: 'mergeable', files: [] });
    expect(prViewOf(jobOf()).conflict).toBeNull();
    expect(hostCalls()).toEqual([]);
  });

  it('Bring up to date fetches the trunk from tfs and pushes the finished merge to tfs, not origin (check 8)', async () => {
    const main = onTfsTrunk({ files: { 'greet.txt': 'hola\n' } });
    const resolved = { 'greet.txt': 'hello\nhola\n', '.work-loop/update.md': '# Brought up to date\n' };
    const runner = await startRunner({ update: [{ write: resolved, git: [['add', '-A'], ['commit', '-q', '--no-edit']] }] }, execWith());
    await runner.readPrMerge('job-1', { force: true });
    expect(runner.dispatch('job-1', { type: 'BringUpToDate' })).toBeNull();
    await until('back at the PR, read again as mergeable', () => jobOf().step === null && jobOf().prMerge?.state === 'mergeable');
    expect(pushes()).toEqual([['git', 'push', 'tfs', `refs/heads/${BRANCH}:refs/heads/${BRANCH}`]]);
    expect(git(root, '--git-dir', bare('tfs'), 'show', `${BRANCH}:greet.txt`)).toBe('hello\nhola');
    expect(git(root, '--git-dir', bare('tfs'), 'merge-base', '--is-ancestor', main, BRANCH)).toBe('');
    expect(branchOn('origin')).toBe(false);
    expect(workspaceOf()?.baseCommit).toBe(main);
    expect(hostCalls()).toEqual([]);
  });

  it('the PR watch sees a --no-ff merge into the TFS trunk and gives PrMerged with its merge commit; before it, or with the remote unreachable, nothing changes (check 9)', async () => {
    const runner = await startRunner({}, execWith());
    const sent = vi.spyOn(runner, 'dispatch');
    await runner.watchPrs();
    expect(sent).not.toHaveBeenCalled();
    expect(jobOf().stage).toBe('pr');

    const merge = onTfsTrunk({ mergeJobBranch: true });
    renameSync(bare('tfs'), join(root, 'away.git'));
    await runner.watchPrs();
    expect(sent).not.toHaveBeenCalled();
    expect(jobOf().stage).toBe('pr');

    renameSync(join(root, 'away.git'), bare('tfs'));
    await runner.watchPrs();
    expect(sent).toHaveBeenCalledWith('job-1', { type: 'PrMerged', sha: merge });
    expect(jobOf().stage).toBe('done');
    expect(hostCalls()).toEqual([]);
  });

  it('after a fast-forward, the merge commit is the branch commit itself', async () => {
    const tip = git(worktree, 'rev-parse', 'HEAD');
    git(worktree, 'push', '-q', 'tfs', `${BRANCH}:main`);
    const w = { jobId: 'job-1', worktree, branch: BRANCH, baseBranch: 'main', baseCommit: tfsTrunk };
    expect(await tfsMergeOf(realExec, w, 'tfs')).toEqual({ merged: true, sha: tip });
    // A later commit on the trunk doesn't move it.
    onTfsTrunk({ files: { 'later.txt': 'later\n' } });
    expect(await tfsMergeOf(realExec, w, 'tfs')).toEqual({ merged: true, sha: tip });
  });
});
