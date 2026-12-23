// Multi-repo jobs, MR4 (docs/multi-repo.md, "Clean-up"): Cancel, Clear and a failed creation remove every repo of a job from its OWN
// rows, and delete a local branch only when the job made it, ARIADNE never pushed it and nothing else uses it. Real git against
// scratch repos and the real safe-remove, through the real Runner. A single-repo job's removal is pinned at the end.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Job, createJob } from '../../src/core/job.js';
import { type Exec, exec as realExec } from '../../src/runner/exec.js';
import { Runner } from '../../src/runner/runner.js';
import { type WorktreeTools, createJobWorktrees, prepareReviewWorktree, prepareReviewWorktrees, reviewFolderOf } from '../../src/runner/worktree.js';
import { Store, type Workspace } from '../../src/store/store.js';
import { execFileSync } from '../helpers/proc.mjs';

// Real git and node several times per test: slow on Windows.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const SAFE_REMOVE = resolve('scripts/safe-remove/safe-remove.cjs');
const AT = '2026-12-23T10:00:00.000Z';

let root: string;
let store: Store;
let runner: Runner;
let notes: string[];
/** Every safe-remove call the runner's exec made: [path, ...flags]. */
let removed: string[][];
let a: Scratch;
let b: Scratch;

interface Scratch {
  path: string;
  trunk: string;
}

function scratchRepo(name: string): Scratch {
  const path = join(root, name);
  const bare = join(root, `${name}.git`);
  mkdirSync(path);
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: path }).toString().trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(path, 'README.md'), `${name}\n`);
  git('add', '.');
  git('commit', '-q', '-m', 'start');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  git('remote', 'add', 'origin', bare);
  git('push', '-q', 'origin', 'main');
  const trunk = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', 'local-feature');
  writeFileSync(join(path, 'local.txt'), 'not on trunk\n');
  git('add', '.');
  git('commit', '-q', '-m', 'local work');
  return { path, trunk };
}

const gitIn = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd }).toString().trim();

function branchExists(repo: string, job: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--verify', '-q', `refs/heads/work-loop/${job}`], { cwd: repo });
    return true;
  } catch {
    return false;
  }
}

/** The tools for a repo's own worktrees: real git, no setup, the real safe-remove. */
const tools = (): WorktreeTools => ({ exec: realExec, setup: undefined, safeRemove: SAFE_REMOVE, node: process.execPath, env: process.env });

/** A runner that has not been started (no job runs): only what the test dispatches happens. `setupB` is beta's setup line. */
function setUp(setupB?: string): void {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'work-loop-cleanup-')));
  a = scratchRepo('alpha');
  b = scratchRepo('beta');
  const data = join(root, 'data');
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, 'repos.json'), JSON.stringify({ [a.path]: { name: 'alpha' }, [b.path]: { name: 'beta', ...(setupB ? { setup: setupB } : {}) } }));
  store = new Store(join(root, 'jobs.sqlite'));
  notes = [];
  removed = [];
  const exec: Exec = async (file, args, opts) => {
    if (args.includes(SAFE_REMOVE)) removed.push(args.filter((x) => x !== SAFE_REMOVE));
    return realExec(file, args, opts);
  };
  runner = new Runner({
    store,
    dataDir: data,
    claude: { file: process.execPath, args: [] },
    hookScript: join(root, 'hook.mjs'),
    safeRemove: SAFE_REMOVE,
    approvalTimeoutMs: 60_000,
    notify: (id, text) => notes.push(`${id}: ${text}`),
    exec,
  });
}

afterEach(() => {
  runner?.stop();
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const dataFolder = (...p: string[]): string => join(root, 'data', 'work', 'jobs', ...p);

/** A two-repo job on alpha and beta, in the stage given (never `queued`: nothing here may start it). */
function twoRepoJob(id: string, patch: Partial<Job> = {}): Job {
  const single = createJob({ id, request: `two repos ${id}`, kind: 'build', repoPath: a.path, baseBranch: 'main' }, AT);
  return { ...single, stage: 'building', extras: [{ name: 'beta', repoPath: b.path, baseBranch: 'main', prRemote: 'origin', after: null }], ...patch };
}

/** Saves the job and makes its job folder with a worktree per repo, through the runner's own `workspace()`. */
async function start(job: Job): Promise<void> {
  store.saveJob(job);
  await (runner as unknown as { workspace(j: Job): Promise<Workspace> }).workspace(job);
}

/** The reviewer's copies of every repo, as a review leaves them when it stops. */
async function reviewCopies(id: string): Promise<void> {
  const rows = store.getWorkspaces(id);
  await prepareReviewWorktrees(tools, rows, reviewFolderOf(rows[0] as Workspace), true);
}

const settle = (id: string): Promise<void> => runner.settled(id);

describe('Cancel on a two-repo job', () => {
  beforeEach(() => setUp());

  it('removes both worktrees and both review copies, one at a time through safe-remove, and deletes both unpushed local branches', async () => {
    await start(twoRepoJob('job-c1'));
    await reviewCopies('job-c1');
    writeFileSync(join(dataFolder('job-c1', 'alpha'), 'a.txt'), 'unfinished\n');
    expect(branchExists(a.path, 'job-c1') && branchExists(b.path, 'job-c1')).toBe(true);

    expect(runner.dispatch('job-c1', { type: 'Cancel' })).toBeNull();
    await settle('job-c1');

    const folder = dataFolder('job-c1');
    const review = `${folder}-review`;
    for (const gone of [join(review, 'alpha'), join(folder, 'alpha'), join(review, 'beta'), join(folder, 'beta')]) expect(existsSync(gone), gone).toBe(false);
    // Each repo's review copy, then its worktree; the primary first. Nothing else is removed.
    expect(removed).toEqual([
      [join(review, 'alpha'), '--worktree', '--force'],
      [join(folder, 'alpha'), '--worktree', '--force'],
      [join(review, 'beta'), '--worktree', '--force'],
      [join(folder, 'beta'), '--worktree', '--force'],
    ]);
    expect(branchExists(a.path, 'job-c1')).toBe(false);
    expect(branchExists(b.path, 'job-c1')).toBe(false);
    // The job folder and the review folder are the record: kept, with the handover folder. The main checkouts are untouched.
    expect(existsSync(join(folder, '.work-loop'))).toBe(true);
    expect(existsSync(join(review, '.work-loop'))).toBe(true);
    for (const repo of [a, b]) {
      expect(existsSync(join(repo.path, 'local.txt'))).toBe(true);
      expect(gitIn(repo.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('local-feature');
    }
    // The rows stay (the record); the job's own record is untouched.
    expect(store.getWorkspaces('job-c1')).toHaveLength(2);
    expect(store.getJob('job-c1')).toMatchObject({ stage: 'done', closed: { reason: 'cancelled by Nick' } });
    expect(notes.filter((n) => n.includes('deleted work-loop/job-c1'))).toHaveLength(2);
  });

  it('keeps a branch ARIADNE pushed and deletes the other', async () => {
    await start(twoRepoJob('job-c2'));
    const wt = dataFolder('job-c2', 'alpha');
    writeFileSync(join(wt, 'a.txt'), 'built\n');
    gitIn(wt, 'add', '-A');
    gitIn(wt, 'commit', '-q', '-m', 'alpha work');
    // The runner records the push BEFORE it makes it (open-pr and Bring up to date); here it is done for real.
    (runner as unknown as { markPushed(id: string): void }).markPushed('job-c2');
    gitIn(wt, 'push', '-q', 'origin', 'work-loop/job-c2');
    expect(store.getWorkspace('job-c2')).toMatchObject({ made: true, pushed: true });

    expect(runner.dispatch('job-c2', { type: 'Cancel' })).toBeNull();
    await settle('job-c2');
    expect(existsSync(wt)).toBe(false);
    expect(branchExists(a.path, 'job-c2')).toBe(true);
    expect(gitIn(a.path, 'log', '-1', '--format=%s', 'refs/heads/work-loop/job-c2')).toBe('alpha work');
    expect(branchExists(b.path, 'job-c2')).toBe(false);
  });

  it("keeps the branch of a repo that has a PR, by the job's own link for the primary and the extra's for an extra", async () => {
    await start(twoRepoJob('job-c3', { prUrl: 'https://github.com/x/alpha/pull/1' }));
    expect(runner.dispatch('job-c3', { type: 'Cancel' })).toBeNull();
    await settle('job-c3');
    expect(branchExists(a.path, 'job-c3')).toBe(true);
    expect(branchExists(b.path, 'job-c3')).toBe(false);

    const base = twoRepoJob('job-c4');
    const [beta] = base.extras ?? [];
    await start({ ...base, extras: [{ ...(beta as NonNullable<typeof beta>), pr: { url: 'https://github.com/x/beta/pull/2', state: 'open', merge: null, sha: null, openedAt: AT, prDraft: null, deploy: null, mergeWhenReady: null, merging: null, mergeError: null } }] });
    expect(runner.dispatch('job-c4', { type: 'Cancel' })).toBeNull();
    await settle('job-c4');
    expect(branchExists(a.path, 'job-c4')).toBe(false);
    expect(branchExists(b.path, 'job-c4')).toBe(true);
  });
});

describe('Clear on a two-repo job', () => {
  beforeEach(() => setUp());

  it('removes both worktrees and review copies and the unpushed branches of a done job', async () => {
    await start(twoRepoJob('job-d1', { stage: 'done', closed: { reason: 'cancelled by Nick' } }));
    await reviewCopies('job-d1');
    expect(runner.dispatch('job-d1', { type: 'Clear' })).toBeNull();
    await settle('job-d1');
    const folder = dataFolder('job-d1');
    for (const gone of [join(`${folder}-review`, 'alpha'), join(folder, 'alpha'), join(`${folder}-review`, 'beta'), join(folder, 'beta')]) expect(existsSync(gone), gone).toBe(false);
    expect(branchExists(a.path, 'job-d1') || branchExists(b.path, 'job-d1')).toBe(false);
    // Cleared once: a second Clear is refused and removes nothing more.
    const before = removed.length;
    expect(runner.dispatch('job-d1', { type: 'Clear' })).toBe('it is already cleared');
    await settle('job-d1');
    expect(removed.length).toBe(before);
  });

  it('keeps every branch of a handed-off job, with the work of each repo committed on it', async () => {
    const handedOff = { kind: 'handoff', at: AT, summary: 'too big', limit: 'files', branch: null } as const;
    await start(twoRepoJob('job-h1', { stage: 'done', outcome: handedOff }));
    writeFileSync(join(dataFolder('job-h1', 'alpha'), 'a.txt'), 'alpha, uncommitted\n');
    writeFileSync(join(dataFolder('job-h1', 'beta'), 'b.txt'), 'beta, uncommitted\n');
    await (runner as unknown as { handOff(id: string): Promise<void> }).handOff('job-h1');

    expect(runner.dispatch('job-h1', { type: 'Clear' })).toBeNull();
    await settle('job-h1');
    expect(existsSync(dataFolder('job-h1', 'alpha'))).toBe(false);
    expect(existsSync(dataFolder('job-h1', 'beta'))).toBe(false);
    // The worktrees went; each branch stayed, holding that repo's work (nothing was lost with the folder).
    for (const [repo, file] of [[a.path, 'a.txt'], [b.path, 'b.txt']] as const) {
      expect(branchExists(repo, 'job-h1')).toBe(true);
      expect(gitIn(repo, 'ls-tree', '-r', '--name-only', 'refs/heads/work-loop/job-h1').split(/\r?\n/)).toContain(file);
    }
  });
});

describe('a job that failed while its worktrees were being made', () => {
  beforeEach(() => setUp('exit 7'));

  it("Cancel removes the repo that was made and the half-made one (a creating row), and both branches the job made", async () => {
    const job = twoRepoJob('job-f1');
    store.saveJob(job);
    await expect((runner as unknown as { workspace(j: Job): Promise<Workspace> }).workspace(job)).rejects.toThrow(/setup/);
    // Alpha is ready; beta's worktree and branch exist, its row is still creating, and the branch is recorded as the job's.
    expect(store.getWorkspaces('job-f1').map((r) => [r.repo, r.state, r.made])).toEqual([
      [undefined, 'ready', true],
      ['beta', 'creating', true],
    ]);
    expect(existsSync(dataFolder('job-f1', 'beta'))).toBe(true);

    expect(runner.dispatch('job-f1', { type: 'Cancel' })).toBeNull();
    await settle('job-f1');
    expect(existsSync(dataFolder('job-f1', 'alpha'))).toBe(false);
    expect(existsSync(dataFolder('job-f1', 'beta'))).toBe(false);
    expect(branchExists(a.path, 'job-f1') || branchExists(b.path, 'job-f1')).toBe(false);
  });
});

describe('a crash-left creating row', () => {
  beforeEach(() => setUp());

  /** Alpha made as usual; beta made by hand and its row left `creating` with no record that the job made the branch. */
  async function crashed(id: string, madeFolder: boolean): Promise<string> {
    const folder = dataFolder(id);
    const primary = { name: 'alpha', primary: true, repoPath: a.path, trunk: 'main', remote: 'origin', tools: tools() };
    await createJobWorktrees(folder, id, [primary], [], (w) => store.saveWorkspace(w));
    const beta = join(folder, 'beta');
    if (madeFolder) gitIn(b.path, 'worktree', 'add', '-q', '-b', `work-loop/${id}`, beta, b.trunk);
    store.saveWorkspace({ jobId: id, worktree: beta, branch: `work-loop/${id}`, baseBranch: 'main', baseCommit: b.trunk, repo: 'beta', repoPath: b.path, state: 'creating' });
    return beta;
  }

  it('is removed at the next Clear, its branch kept because nothing records that the job made it', async () => {
    const beta = await crashed('job-x1', true);
    store.saveJob(twoRepoJob('job-x1', { stage: 'done', closed: { reason: 'cancelled by Nick' } }));
    expect(runner.dispatch('job-x1', { type: 'Clear' })).toBeNull();
    await settle('job-x1');
    expect(existsSync(beta)).toBe(false);
    expect(existsSync(dataFolder('job-x1', 'alpha'))).toBe(false);
    expect(branchExists(a.path, 'job-x1')).toBe(false);
    expect(branchExists(b.path, 'job-x1')).toBe(true);
  });

  it("is skipped quietly when the crash came before its worktree was made", async () => {
    await crashed('job-x2', false);
    store.saveJob(twoRepoJob('job-x2', { stage: 'done', closed: { reason: 'cancelled by Nick' } }));
    expect(runner.dispatch('job-x2', { type: 'Clear' })).toBeNull();
    await settle('job-x2');
    expect(existsSync(dataFolder('job-x2', 'alpha'))).toBe(false);
    expect(notes.filter((n) => n.includes("couldn't"))).toEqual([]);
    expect(branchExists(b.path, 'job-x2')).toBe(false);
  });
});

describe('another job and a link that points at it', () => {
  beforeEach(() => setUp());

  it("keeps a second job's worktrees and branches in the same two repos, and its files, when a link in the first job's node_modules points into them", async () => {
    await start(twoRepoJob('job-s1'));
    await start(twoRepoJob('job-s2'));
    const other = dataFolder('job-s2', 'beta');
    writeFileSync(join(other, 'precious.txt'), 'the second job\n');
    const listing = (): string[] => readdirSync(other).sort();
    const before = listing();
    // What setup leaves: links in node_modules, here into the other job's beta worktree, into this job's own beta worktree
    // and into a main checkout.
    const modules = join(dataFolder('job-s1', 'alpha'), 'node_modules');
    mkdirSync(modules);
    symlinkSync(other, join(modules, 'other-beta'), 'junction');
    symlinkSync(dataFolder('job-s1', 'beta'), join(modules, 'own-beta'), 'junction');
    symlinkSync(b.path, join(modules, 'beta-main'), 'junction');

    expect(runner.dispatch('job-s1', { type: 'Cancel' })).toBeNull();
    await settle('job-s1');

    expect(existsSync(dataFolder('job-s1', 'alpha'))).toBe(false);
    expect(existsSync(dataFolder('job-s1', 'beta'))).toBe(false);
    expect(branchExists(a.path, 'job-s1') || branchExists(b.path, 'job-s1')).toBe(false);
    // The second job: worktrees, files and branches whole, and still checked out on them.
    expect(listing()).toEqual(before);
    expect(readFileSync(join(other, 'precious.txt'), 'utf8')).toBe('the second job\n');
    for (const [repo, name] of [[a.path, 'alpha'], [b.path, 'beta']] as const) {
      expect(branchExists(repo, 'job-s2')).toBe(true);
      expect(gitIn(dataFolder('job-s2', name), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('work-loop/job-s2');
    }
    // The main checkouts: files, branch and every worktree git still lists for them.
    for (const repo of [a, b]) {
      expect(readFileSync(join(repo.path, 'local.txt'), 'utf8')).toBe('not on trunk\n');
      expect(readdirSync(repo.path).sort()).toEqual(['.git', 'README.md', 'local.txt']);
    }
    expect(gitIn(b.path, 'worktree', 'list', '--porcelain')).toContain(other.split(sep).join('/'));
  });

  it("won't remove a main checkout, or another job's folder, even when a corrupt row names it", async () => {
    await start(twoRepoJob('job-s3'));
    await start(twoRepoJob('job-s4'));
    await start(twoRepoJob('job-s5'));
    // job-s3's beta row names beta's main checkout; job-s4's names job-s5's alpha worktree. Neither is where the job's own
    // worktree for that repo is (<job folder>/<repo>), so neither may be removed, whatever the row says.
    const otherJobs = dataFolder('job-s5', 'alpha');
    const corrupt = (id: string, worktree: string): void =>
      store.saveWorkspace({ jobId: id, worktree, branch: `work-loop/${id}`, baseBranch: 'main', baseCommit: b.trunk, repo: 'beta', repoPath: b.path, state: 'ready', made: true });
    corrupt('job-s3', b.path);
    corrupt('job-s4', otherJobs);
    for (const id of ['job-s3', 'job-s4']) {
      expect(runner.dispatch(id, { type: 'Cancel' })).toBeNull();
      await settle(id);
    }
    expect(existsSync(join(b.path, 'README.md'))).toBe(true);
    expect(existsSync(join(otherJobs, 'README.md'))).toBe(true);
    expect(removed.map((r) => r[0])).not.toContain(b.path);
    expect(removed.map((r) => r[0])).not.toContain(otherJobs);
    expect(notes.filter((n) => n.includes("not one of this job's worktrees"))).toHaveLength(2);
    // Their own alpha worktrees, which the rows do name correctly, still went.
    expect(existsSync(dataFolder('job-s3', 'alpha')) || existsSync(dataFolder('job-s4', 'alpha'))).toBe(false);
    // And the branch of a worktree that wasn't removed stays: git refuses a branch that is checked out, and ARIADNE never forces it.
    expect(existsSync(dataFolder('job-s5', 'alpha'))).toBe(true);
  });
});

describe('the store keeps what clean-up reads', () => {
  beforeEach(() => setUp());

  it('never loses made or pushed to a save from an older copy of the row', () => {
    const row: Workspace = { jobId: 'j', worktree: join(root, 'w'), branch: 'work-loop/j', baseBranch: 'main', baseCommit: 'abc' };
    store.saveWorkspace(row);
    expect(store.getWorkspace('j')).toEqual(row);
    store.saveWorkspace({ ...row, made: true });
    store.saveWorkspace({ ...row, pushed: true });
    store.saveWorkspace({ ...row, baseCommit: 'def' });
    expect(store.getWorkspace('j')).toEqual({ ...row, baseCommit: 'def', made: true, pushed: true });
  });
});

describe('a single-repo job reads and behaves exactly as before', () => {
  beforeEach(() => setUp());

  const single = (id: string, patch: Partial<Job> = {}): Job => ({ ...createJob({ id, request: `one repo ${id}`, kind: 'build', repoPath: a.path, baseBranch: 'main' }, AT), stage: 'building', ...patch });

  it('Cancel removes its reviewer copy then its worktree, nothing else, and keeps its branch and its five-field row', async () => {
    const job = single('job-o1');
    await start(job);
    const row = store.getWorkspace('job-o1') as Workspace;
    expect(Object.keys(row).sort()).toEqual(['baseBranch', 'baseCommit', 'branch', 'jobId', 'worktree']);
    await prepareReviewWorktree(tools(), row, `${row.worktree}-review`, true);
    // markPushed (open-pr and Bring up to date call it) leaves a single-repo row alone.
    (runner as unknown as { markPushed(id: string): void }).markPushed('job-o1');
    expect(store.getWorkspaces('job-o1')).toEqual([row]);

    expect(runner.dispatch('job-o1', { type: 'Cancel' })).toBeNull();
    await settle('job-o1');
    expect(removed).toEqual([
      [`${row.worktree}-review`, '--worktree', '--force'],
      [row.worktree, '--worktree', '--force'],
    ]);
    expect(existsSync(row.worktree) || existsSync(`${row.worktree}-review`)).toBe(false);
    // As always: the branch stays, nothing is deleted, nothing is said of one.
    expect(branchExists(a.path, 'job-o1')).toBe(true);
    expect(notes.filter((n) => /deleted|kept work-loop/.test(n))).toEqual([]);
    expect(store.getWorkspaces('job-o1')).toEqual([row]);
  });

  it('Clear of a done job removes the same two paths and keeps the branch', async () => {
    await start(single('job-o2', { stage: 'done', prUrl: 'https://example/pr/1', closed: { reason: 'cancelled by Nick' } }));
    const row = store.getWorkspace('job-o2') as Workspace;
    await prepareReviewWorktree(tools(), row, `${row.worktree}-review`, true);
    expect(runner.dispatch('job-o2', { type: 'Clear', anyway: true })).toBeNull();
    await settle('job-o2');
    expect(removed.map((r) => r[0])).toEqual([`${row.worktree}-review`, row.worktree]);
    expect(branchExists(a.path, 'job-o2')).toBe(true);
  });

  it('a hand off commits only its own worktree: no extra repo is touched', async () => {
    const handedOff = { kind: 'handoff', at: AT, summary: 'too big', limit: 'files', branch: null } as const;
    await start(single('job-o3', { stage: 'done', outcome: handedOff }));
    writeFileSync(join(dataFolder('job-o3'), 'a.txt'), 'x\n');
    await (runner as unknown as { handOff(id: string): Promise<void> }).handOff('job-o3');
    expect(gitIn(dataFolder('job-o3'), 'log', '-1', '--format=%s')).toBe('Work in progress, committed by ARIADNE for hand off');
    expect(store.getWorkspaces('job-o3')).toHaveLength(1);
  });
});

describe('nothing finds a branch by looking for it', () => {
  it('no code path lists branches, searches them by pattern, prunes worktrees or cleans: the one branch command is a delete by exact name', () => {
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|mjs|js|cjs)$/.test(e.name)) files.push(p);
      }
    };
    for (const dir of ['src', 'hook', 'scripts']) walk(dir);
    const code = (f: string): string => readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const forbidden = /for-each-ref|show-ref|'prune'|worktree prune|--list\b|'--merged'|'--no-merged'|'--contains'|'--points-at'|'-a'\s*[,\]]|'-r'\s*[,\]]|'worktree',\s*'list'/;
    const branchCommands: string[] = [];
    for (const f of files) {
      const text = code(f);
      expect(text, f).not.toMatch(forbidden);
      for (const m of text.matchAll(/\[\s*'branch'\s*,([^\]]*)\]/g)) branchCommands.push(`${f.split(sep).join('/')}: ${(m[1] ?? '').trim()}`);
    }
    expect(branchCommands).toEqual(["src/runner/worktree.ts: '-D', branch"]);
    // And the exact name is checked first: nothing but this job's own work-loop/<job> is accepted.
    expect(readFileSync('src/runner/worktree.ts', 'utf8')).toMatch(/branch !== `work-loop\/\$\{jobId\}`/);
  });
});
