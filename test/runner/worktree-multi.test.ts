// Multi-repo jobs, MR2 (docs/multi-repo.md): the plain job folder with a worktree per repo, and the reviewer's folder with one
// detached copy per repo. Real git against scratch repos, each with its own bare origin and a checkout that is AHEAD of its
// trunk (so a worktree that started from the checkout, not a fresh fetch, would be caught). A single-repo job's paths and
// rows are pinned here too: they must read exactly as before.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Job, createJob } from '../../src/core/job.js';
import { type Exec, exec as realExec } from '../../src/runner/exec.js';
import { Runner } from '../../src/runner/runner.js';
import {
  HANDOVER_DIR,
  type JobRepoPlan,
  type WorktreeTools,
  createJobWorktrees,
  createWorktree,
  isMultiRepo,
  prepareReviewWorktree,
  prepareReviewWorktrees,
  reviewCopyOf,
  reviewFolderOf,
} from '../../src/runner/worktree.js';
import { Store, type Workspace } from '../../src/store/store.js';
import { execFileSync } from '../helpers/proc.mjs';

// Real git, several processes per test: slow on Windows.
vi.setConfig({ testTimeout: 60_000 });

let root: string;

interface Scratch {
  /** The checkout (on a feature branch, ahead of the trunk). */
  path: string;
  /** The commit the trunk is at on its remote. */
  trunk: string;
}

/** A repo with a bare remote of the given name, its trunk `main` pushed there, and a checkout one commit past it. */
function scratchRepo(name: string, remote = 'origin'): Scratch {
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
  git('remote', 'add', remote, bare);
  git('push', '-q', remote, 'main');
  const trunk = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', 'local-feature');
  writeFileSync(join(path, 'local.txt'), 'not on trunk\n');
  git('add', '.');
  git('commit', '-q', '-m', 'local work');
  return { path, trunk };
}

/** A file's text with git's autocrlf line endings undone. */
const contents = (file: string): string => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

const gitIn = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd }).toString().trim();

/** The tools for a repo: real git, an optional setup line, and a record of every setup that ran and where. */
function toolsFor(setup: string | undefined, ran: string[] = []): WorktreeTools {
  const exec: Exec = async (file, args, opts) => {
    const r = await realExec(file, args, opts);
    if (setup !== undefined && (file === 'cmd.exe' || file === 'sh') && args.some((a) => a.includes(setup))) ran.push(opts?.cwd ?? '');
    return r;
  };
  return { exec, setup, safeRemove: join(root, 'safe-remove.cjs'), node: process.execPath, env: process.env };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-multi-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const JOB = 'job-mr2';

function plans(a: Scratch, b: Scratch, opts: { setupB?: string; ran?: string[] } = {}): JobRepoPlan[] {
  return [
    { name: 'alpha', primary: true, repoPath: a.path, trunk: 'main', remote: 'origin', tools: toolsFor('echo setup-alpha', opts.ran) },
    // The second repo's PR remote is not called origin: its trunk must be fetched through that one.
    { name: 'beta', primary: false, repoPath: b.path, trunk: 'main', remote: 'upstream', tools: toolsFor(opts.setupB ?? 'echo setup-beta', opts.ran) },
  ];
}

describe('a two-repo job', () => {
  it('makes the job folder and a worktree per repo, each on work-loop/<job> from its own trunk, with two rows', async () => {
    const a = scratchRepo('alpha');
    const b = scratchRepo('beta', 'upstream');
    const ran: string[] = [];
    const store = new Store(join(root, 'jobs.sqlite'));
    const folder = join(root, 'work', 'jobs', JOB);

    const rows = await createJobWorktrees(folder, JOB, plans(a, b, { ran }), store.getWorkspaces(JOB), (w) => store.saveWorkspace(w));

    // The plain job folder holds .work-loop and a worktree per repo; the worktrees hold no handover folder of their own.
    expect(existsSync(join(folder, HANDOVER_DIR))).toBe(true);
    for (const name of ['alpha', 'beta']) {
      expect(existsSync(join(folder, name, '.git'))).toBe(true);
      expect(existsSync(join(folder, name, HANDOVER_DIR))).toBe(false);
    }
    // Each on work-loop/<job>, at ITS OWN trunk's commit (not the checkout's feature branch).
    expect(gitIn(join(folder, 'alpha'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(`work-loop/${JOB}`);
    expect(gitIn(join(folder, 'beta'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(`work-loop/${JOB}`);
    expect(gitIn(join(folder, 'alpha'), 'rev-parse', 'HEAD')).toBe(a.trunk);
    expect(gitIn(join(folder, 'beta'), 'rev-parse', 'HEAD')).toBe(b.trunk);
    expect(existsSync(join(folder, 'alpha', 'local.txt'))).toBe(false);
    // Each repo's own setup ran in its own worktree, and each repo excludes the handover folder in its own info/exclude.
    expect(ran.map((p) => basename(p)).sort()).toEqual(['alpha', 'beta']);
    for (const name of ['alpha', 'beta']) {
      const common = gitIn(join(folder, name), 'rev-parse', '--path-format=absolute', '--git-common-dir');
      expect(readFileSync(join(common, 'info', 'exclude'), 'utf8')).toContain(`/${HANDOVER_DIR}/`);
    }

    // Two rows: the primary's as getWorkspace always returned it (no repo), and the extra's, both ready.
    expect(rows).toHaveLength(2);
    const stored = store.getWorkspaces(JOB);
    expect(stored).toEqual([
      { jobId: JOB, worktree: join(folder, 'alpha'), branch: `work-loop/${JOB}`, baseBranch: 'main', baseCommit: a.trunk, state: 'ready', made: true },
      {
        jobId: JOB,
        worktree: join(folder, 'beta'),
        branch: `work-loop/${JOB}`,
        baseBranch: 'main',
        baseCommit: b.trunk,
        repo: 'beta',
        repoPath: b.path,
        state: 'ready',
        position: 1,
        made: true,
      },
    ]);
    expect(store.getWorkspace(JOB)).toEqual(stored[0]);
    expect(isMultiRepo(stored)).toBe(true);
    store.close();
  });

  it("writes each repo's row before its worktree is made, creating then ready", async () => {
    const a = scratchRepo('alpha');
    const b = scratchRepo('beta', 'upstream');
    const folder = join(root, 'work', 'jobs', JOB);
    const seen: { repo: string | undefined; state: string | undefined; made: boolean | undefined; folderThere: boolean }[] = [];
    await createJobWorktrees(folder, JOB, plans(a, b), [], (w) => seen.push({ repo: w.repo, state: w.state, made: w.made, folderThere: existsSync(w.worktree) }));
    // `made` (MR4) is recorded the moment `git worktree add -b` has gone through, so a setup that fails leaves a branch clean-up may delete.
    expect(seen).toEqual([
      { repo: undefined, state: 'creating', made: undefined, folderThere: false },
      { repo: undefined, state: 'creating', made: true, folderThere: true },
      { repo: undefined, state: 'ready', made: true, folderThere: true },
      { repo: 'beta', state: 'creating', made: undefined, folderThere: false },
      { repo: 'beta', state: 'creating', made: true, folderThere: true },
      { repo: 'beta', state: 'ready', made: true, folderThere: true },
    ]);
  });

  it('leaves the first repo ready and a creating row for the second when the second fails', async () => {
    const a = scratchRepo('alpha');
    const b = scratchRepo('beta', 'upstream');
    const store = new Store(join(root, 'jobs.sqlite'));
    const folder = join(root, 'work', 'jobs', JOB);
    await expect(
      createJobWorktrees(folder, JOB, plans(a, b, { setupB: 'exit 7' }), store.getWorkspaces(JOB), (w) => store.saveWorkspace(w)),
    ).rejects.toThrow(/setup/);

    const rows = store.getWorkspaces(JOB);
    expect(rows.map((r) => [r.repo, r.state])).toEqual([
      [undefined, 'ready'],
      ['beta', 'creating'],
    ]);
    // The creating row says what clean-up needs to find: where, on which branch, from which commit.
    expect(rows[1]).toMatchObject({ worktree: join(folder, 'beta'), branch: `work-loop/${JOB}`, baseCommit: b.trunk, repoPath: b.path });

    // Resume: the ready repo is kept as it is, and the half-made one is refused rather than made over.
    await expect(
      createJobWorktrees(folder, JOB, plans(a, b), rows, (w) => store.saveWorkspace(w)),
    ).rejects.toThrow(/left half made/);
    expect(store.getWorkspaces(JOB).map((r) => r.state)).toEqual(['ready', 'creating']);
    store.close();
  });

  it('keeps a ready repo and makes only the one with no row', async () => {
    const a = scratchRepo('alpha');
    const b = scratchRepo('beta', 'upstream');
    const folder = join(root, 'work', 'jobs', JOB);
    const [first] = await createJobWorktrees(folder, JOB, plans(a, b).slice(0, 1), [], () => {});
    const ran: string[] = [];
    const rows = await createJobWorktrees(folder, JOB, plans(a, b, { ran }), [first as Workspace], () => {});
    expect(rows[0]).toEqual(first);
    expect(rows.map((r) => r.state)).toEqual(['ready', 'ready']);
    expect(ran.map((p) => basename(p))).toEqual(['beta']);
  });

  it('refuses a fourth repo, a repeated name and a name that is not a plain folder, before making anything', async () => {
    const a = scratchRepo('alpha');
    const b = scratchRepo('beta', 'upstream');
    const folder = join(root, 'work', 'jobs', JOB);
    const [p, q] = plans(a, b) as [JobRepoPlan, JobRepoPlan];
    await expect(createJobWorktrees(folder, JOB, [p, q, { ...q, name: 'c' }, { ...q, name: 'd' }], [], () => {})).rejects.toThrow(/at most 3/);
    await expect(createJobWorktrees(folder, JOB, [p, { ...q, name: 'ALPHA' }], [], () => {})).rejects.toThrow(/both called/);
    await expect(createJobWorktrees(folder, JOB, [p, { ...q, name: '../x' }], [], () => {})).rejects.toThrow(/letters, digits/);
    expect(existsSync(folder)).toBe(false);
  });
});

describe('the reviewer of a two-repo job', () => {
  it('gets a plain folder holding one detached copy per repo of the committed work', async () => {
    const a = scratchRepo('alpha');
    const b = scratchRepo('beta', 'upstream');
    const folder = join(root, 'work', 'jobs', JOB);
    const rows = await createJobWorktrees(folder, JOB, plans(a, b), [], () => {});
    // Uncommitted work in each worktree: the app commits it before the reviewer's copy is made.
    writeFileSync(join(folder, 'alpha', 'a.txt'), 'built in alpha\n');
    writeFileSync(join(folder, 'beta', 'b.txt'), 'built in beta\n');
    const primary = rows[0] as Workspace;
    const review = reviewFolderOf(primary);
    expect(review).toBe(`${folder}-review`);

    await prepareReviewWorktrees((w) => toolsFor(w.repo === 'beta' ? 'echo setup-beta' : 'echo setup-alpha'), rows, review, true);

    // A plain folder with its own handover folder: not itself a worktree.
    expect(existsSync(join(review, HANDOVER_DIR))).toBe(true);
    expect(existsSync(join(review, '.git'))).toBe(false);
    for (const [w, file, text] of [
      [rows[0] as Workspace, 'a.txt', 'built in alpha\n'],
      [rows[1] as Workspace, 'b.txt', 'built in beta\n'],
    ] as const) {
      const copy = reviewCopyOf(primary, w);
      expect(copy).toBe(join(review, w.repo ?? 'alpha'));
      // Detached, at the committed work, which is the builder's branch's tip.
      expect(gitIn(copy, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
      expect(gitIn(copy, 'rev-parse', 'HEAD')).toBe(gitIn(w.worktree, 'rev-parse', 'HEAD'));
      expect(gitIn(copy, 'rev-parse', 'HEAD')).not.toBe(w.baseCommit);
      expect(contents(join(copy, file))).toBe(text);
      expect(existsSync(join(copy, HANDOVER_DIR))).toBe(false);
    }
    // The other repo's file is in neither copy.
    expect(existsSync(join(review, 'alpha', 'b.txt'))).toBe(false);
    expect(existsSync(join(review, 'beta', 'a.txt'))).toBe(false);
    // The builder's own worktrees are left committed, nothing outside the handover folder uncommitted.
    expect(gitIn(join(folder, 'alpha'), 'status', '--porcelain')).toBe('');
  });

  it('keeps the copies of a resumed reviewer, and does not make a second set', async () => {
    const a = scratchRepo('alpha');
    const b = scratchRepo('beta', 'upstream');
    const folder = join(root, 'work', 'jobs', JOB);
    const rows = await createJobWorktrees(folder, JOB, plans(a, b), [], () => {});
    const review = reviewFolderOf(rows[0] as Workspace);
    const tools = (): WorktreeTools => toolsFor(undefined);
    await prepareReviewWorktrees(tools, rows, review, true);
    writeFileSync(join(review, 'alpha', 'findings-so-far.txt'), 'reviewer notes\n');
    await prepareReviewWorktrees(tools, rows, review, false);
    expect(contents(join(review, 'alpha', 'findings-so-far.txt'))).toBe('reviewer notes\n');
  });
});

describe('a single-repo job reads exactly as before', () => {
  it('createWorktree returns the five fields, no state, with .work-loop inside the worktree and no row before it', async () => {
    const a = scratchRepo('alpha');
    const worktree = join(root, 'work', 'jobs', JOB);
    const w = await createWorktree(toolsFor(undefined), a.path, worktree, JOB, 'main');
    expect(w).toEqual({ jobId: JOB, worktree, branch: `work-loop/${JOB}`, baseBranch: 'main', baseCommit: a.trunk });
    expect(Object.keys(w).sort()).toEqual(['baseBranch', 'baseCommit', 'branch', 'jobId', 'worktree']);
    expect(existsSync(join(worktree, HANDOVER_DIR))).toBe(true);
    expect(gitIn(worktree, 'rev-parse', 'HEAD')).toBe(a.trunk);
  });

  it("stores one row in the shape it always had, which getWorkspace and getWorkspaces both give", async () => {
    const a = scratchRepo('alpha');
    const store = new Store(join(root, 'jobs.sqlite'));
    const worktree = join(root, 'work', 'jobs', JOB);
    const w = await createWorktree(toolsFor(undefined), a.path, worktree, JOB, 'main');
    store.saveWorkspace(w);
    expect(store.getWorkspace(JOB)).toEqual(w);
    expect(store.getWorkspaces(JOB)).toEqual([w]);
    expect(isMultiRepo(store.getWorkspaces(JOB))).toBe(false);
    store.close();
  });

  it('keeps the reviewer at <worktree>-review, itself the detached worktree, with .work-loop inside it', async () => {
    const a = scratchRepo('alpha');
    const worktree = join(root, 'work', 'jobs', JOB);
    const w = await createWorktree(toolsFor(undefined), a.path, worktree, JOB, 'main');
    writeFileSync(join(worktree, 'x.txt'), 'x\n');
    await prepareReviewWorktree(toolsFor(undefined), w, `${worktree}-review`, true);
    const copy = `${worktree}-review`;
    expect(existsSync(join(copy, '.git'))).toBe(true);
    expect(gitIn(copy, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
    expect(contents(join(copy, 'x.txt'))).toBe('x\n');
    expect(existsSync(join(copy, HANDOVER_DIR))).toBe(true);
  });
});

describe("the runner's workspace()", () => {
  type WithWorkspace = { workspace(job: Job): Promise<Workspace> };

  function runnerFor(store: Store, config: Record<string, object>): WithWorkspace {
    const data = join(root, 'data');
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, 'repos.json'), JSON.stringify(config));
    return new Runner({
      store,
      dataDir: data,
      claude: { file: process.execPath, args: [] },
      hookScript: join(root, 'hook.mjs'),
      safeRemove: join(root, 'safe-remove.cjs'),
      approvalTimeoutMs: 60_000,
    }) as unknown as WithWorkspace;
  }

  it('puts a single-repo job at <data>/work/jobs/<job> with one row, as before', async () => {
    const a = scratchRepo('alpha');
    const store = new Store(join(root, 'jobs.sqlite'));
    const runner = runnerFor(store, { [a.path]: {} });
    const job = createJob({ id: JOB, request: 'one repo', kind: 'build', repoPath: a.path, baseBranch: 'main' }, '2026-12-22T10:00:00.000Z');
    const w = await runner.workspace(job);
    expect(w).toEqual({ jobId: JOB, worktree: join(root, 'data', 'work', 'jobs', JOB), branch: `work-loop/${JOB}`, baseBranch: 'main', baseCommit: a.trunk });
    expect(store.getWorkspaces(JOB)).toEqual([w]);
    expect(existsSync(join(w.worktree, HANDOVER_DIR))).toBe(true);
    // Asked again, it is the stored row and makes nothing more.
    expect(await runner.workspace(job)).toEqual(w);
    store.close();
  });

  it("makes a job with extras the job folder, a worktree per repo and two rows, using each repo's own PR remote", async () => {
    const a = scratchRepo('alpha');
    const b = scratchRepo('beta', 'upstream');
    const store = new Store(join(root, 'jobs.sqlite'));
    const runner = runnerFor(store, { [a.path]: { name: 'alpha' }, [b.path]: { name: 'beta', prRemote: 'upstream' } });
    const single = createJob({ id: JOB, request: 'two repos', kind: 'build', repoPath: a.path, baseBranch: 'main' }, '2026-12-22T10:00:00.000Z');
    const job: Job = { ...single, extras: [{ name: 'beta', repoPath: b.path, baseBranch: 'main', prRemote: 'upstream', after: null }] };
    const w = await runner.workspace(job);
    const folder = join(root, 'data', 'work', 'jobs', JOB);
    expect(w.worktree).toBe(join(folder, 'alpha'));
    expect(store.getWorkspace(JOB)).toEqual(w);
    expect(store.getWorkspaces(JOB).map((r) => [r.repo, r.worktree, r.baseCommit, r.state])).toEqual([
      [undefined, join(folder, 'alpha'), a.trunk, 'ready'],
      ['beta', join(folder, 'beta'), b.trunk, 'ready'],
    ]);
    store.close();
  });
});
