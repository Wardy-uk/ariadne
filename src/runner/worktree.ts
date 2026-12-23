// A git worktree per job, on its own branch. The handover files live in it, in a folder git ignores through
// the repo's .git/info/exclude, so ticket content never reaches a commit and the repo's .gitignore is untouched.
//
// A worktree is only ever removed through the repo's scripts/safe-remove/safe-remove.cjs --worktree, never rm -rf, git clean or git worktree
// remove: a repo's setup (npm ci in an npm workspace) leaves links in node_modules, and deleting through one has
// deleted the main checkout before. test/runner/removal.test.ts holds the app to this.

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { MAX_REPOS } from '../core/multirepo.js';
import { type FileChange, type SizeLimits, type SizeMeasure, measureDiff, parseNumstat } from '../core/size.js';
import { isPlainRemoteName } from '../core/tfs.js';
import { type Workspace, type WorkspaceState, workspaceReady } from '../store/store.js';
import { type Exec, run } from './exec.js';
import { fetchTrunk, isPlainRepoName } from './repos.js';

export const HANDOVER_DIR = '.work-loop';

/** How the app sets up and removes worktrees: the repo's setup command, and the path to safe-remove.js. */
export interface WorktreeTools {
  exec: Exec;
  /** The repo's setup command line from repos.json (e.g. `npm ci`), run in every new worktree. */
  setup: string | undefined;
  /** Absolute path to the repo's scripts/safe-remove/safe-remove.cjs. */
  safeRemove: string;
  /** The node that runs it. In the desktop app, process.execPath is Electron's, not node. */
  node: string;
  env: NodeJS.ProcessEnv;
  /**
   * Variables `node` needs to run as node (an installed copy's own exe: ELECTRON_RUN_AS_NODE=1), added to safe-remove's
   * environment only: never the repo's setup command's.
   */
  nodeEnv?: Record<string, string>;
}

/** What a worktree of a multi-repo job does differently (D41, MR2). A single-repo job passes none: its worktree is as it was. */
export interface WorktreeOptions {
  /**
   * Told what is about to be made (its path, branch and base commit are known) just BEFORE `git worktree add`, so the
   * caller can write the repo's row first: a crash mid-creation leaves a row for clean-up to find.
   */
  beforeAdd?: (w: Workspace) => void;
  /** Told as soon as `git worktree add -b` has gone through, so the caller can record that the job made the branch (MR4). */
  afterAdd?: (w: Workspace) => void;
  /** False: no `.work-loop/` inside this worktree (a multi-repo job's handover files are in the job folder). Default true. */
  handover?: boolean;
}

/** A new worktree on branch work-loop/<job>, from a fresh fetch of the trunk from the repo's PR remote, set up. */
export async function createWorktree(
  t: WorktreeTools,
  repo: string,
  worktree: string,
  jobId: string,
  trunk: string,
  remote = 'origin',
  options: WorktreeOptions = {},
): Promise<Workspace> {
  const baseCommit = await fetchTrunk(t.exec, repo, trunk, remote);
  const branch = `work-loop/${jobId}`;
  const made: Workspace = { jobId, worktree, branch, baseBranch: trunk, baseCommit };
  options.beforeAdd?.(made);
  mkdirSync(dirname(worktree), { recursive: true });
  await run(t.exec, 'git', ['worktree', 'add', '-b', branch, worktree, baseCommit], repo);
  options.afterAdd?.(made);
  await excludeHandover(t.exec, worktree);
  if (options.handover !== false) mkdirSync(join(worktree, HANDOVER_DIR), { recursive: true });
  await runSetup(t, worktree);
  return made;
}

/** One repo of a multi-repo job, as `createJobWorktrees` makes it: its own checkout, trunk, PR remote and setup. */
export interface JobRepoPlan {
  /** The name Nick uses for it: also its subfolder in the job folder. */
  name: string;
  /** True for the job's own repo (its row has no `repo`); false for an extra. */
  primary: boolean;
  repoPath: string;
  trunk: string;
  /** The git remote its trunk is fetched from (and its PR goes to). */
  remote: string;
  /** Its own setup command and safe-remove: tools are per repo. */
  tools: WorktreeTools;
}

/** Whether the job's rows are a multi-repo job's: any row names a repo (only an extra's does). */
export function isMultiRepo(rows: Workspace[]): boolean {
  return rows.some((r) => r.repo !== undefined);
}

/** A repo's folder name inside a multi-repo job: an extra's `repo`; the primary's row has none, its worktree's folder is it. */
export function folderNameOf(w: Workspace): string {
  return w.repo ?? basename(w.worktree);
}

/** The plain job folder of a multi-repo job, holding `.work-loop/` and a worktree per repo: the primary's worktree's parent. */
export function jobFolderOf(primary: Workspace): string {
  return dirname(primary.worktree);
}

/** The reviewer's plain folder of a multi-repo job, beside the job's, holding one detached worktree per repo. */
export function reviewFolderOf(primary: Workspace): string {
  return `${jobFolderOf(primary)}-review`;
}

/** The reviewer's detached copy of one repo of a multi-repo job. */
export function reviewCopyOf(primary: Workspace, w: Workspace): string {
  return join(reviewFolderOf(primary), folderNameOf(w));
}

/**
 * A multi-repo job's workspaces (docs/multi-repo.md, "What may be edited", option C): the plain job folder
 * `<jobFolder>/` holding `.work-loop/`, and a worktree per repo at `<jobFolder>/<repo>/`, each on `work-loop/<job>` from a
 * fresh fetch of its own trunk through its own PR remote, with its own setup and `info/exclude`. The repos are made one at a
 * time, in order (the primary first). Each repo's row is saved BEFORE its worktree is made (`creating`, with its base
 * commit) and again `ready` once it is set up, so a failure on the second leaves the first ready and the second `creating`.
 * `rows` are the job's rows as stored: a ready repo is kept as it is; a repo with no row is made; a `creating` one whose
 * folder is gone is made again, and one whose folder is there is refused (clean-up of a half-made worktree is MR4's).
 * Returns every repo's row, in `repos`' order.
 */
export async function createJobWorktrees(
  jobFolder: string,
  jobId: string,
  repos: JobRepoPlan[],
  rows: Workspace[],
  save: (w: Workspace) => void,
): Promise<Workspace[]> {
  if (repos.length > MAX_REPOS) throw new Error(`a job can change at most ${MAX_REPOS} repos, this one names ${repos.length}`);
  const seen = new Set<string>();
  for (const r of repos) {
    if (!isPlainRepoName(r.name)) throw new Error(`can't make a folder for repo "${r.name}": its name must be letters, digits, ".", "_" or "-"`);
    if (seen.has(r.name.toLowerCase())) throw new Error(`two repos of the job are both called "${r.name}"`);
    seen.add(r.name.toLowerCase());
  }
  mkdirSync(join(jobFolder, HANDOVER_DIR), { recursive: true });
  const made: Workspace[] = [];
  for (const r of repos) {
    // `made` (the job made the branch) is set once `git worktree add -b` has gone through, so clean-up may delete it (MR4).
    const row = (w: Workspace, state: WorkspaceState, made = false): Workspace => {
      const base: Workspace = r.primary ? { ...w, state } : { ...w, repo: r.name, repoPath: r.repoPath, state };
      return made ? { ...base, made: true } : base;
    };
    const had = rows.find((x) => (r.primary ? x.repo === undefined : x.repo === r.name));
    if (had && workspaceReady(had)) {
      made.push(had);
      continue;
    }
    const worktree = join(jobFolder, r.name);
    if (had && existsSync(worktree)) throw new Error(`${r.name}'s worktree was left half made (${worktree}): clean it up, then Resume`);
    const w = await createWorktree(r.tools, r.repoPath, worktree, jobId, r.trunk, r.remote, {
      handover: false,
      beforeAdd: (planned) => save(row(planned, 'creating')),
      afterAdd: (planned) => save(row(planned, 'creating', true)),
    });
    const ready = row(w, 'ready', true);
    save(ready);
    made.push(ready);
  }
  return made;
}

/**
 * Runs the repo's setup command line in a new worktree. It is Nick's own line from repos.json, never job text, so
 * it goes through the shell like a line he types; npm is a .cmd on Windows, which only runs through cmd.
 */
export async function runSetup(t: WorktreeTools, worktree: string): Promise<void> {
  if (!t.setup?.trim()) return;
  const [file, args] = process.platform === 'win32' ? ['cmd.exe', ['/d', '/s', '/c', `"${t.setup}"`]] : ['sh', ['-c', t.setup]];
  const r = await t.exec(file, args, { cwd: worktree, env: t.env, verbatim: true });
  if (r.code !== 0) throw new Error(`the repo's setup (${t.setup}) failed in ${worktree}: ${(r.stderr || r.stdout).trim().slice(-500)}`);
}

/** Removes a worktree through safe-remove.js, which unlinks any links in it before it deletes anything. */
export async function removeWorktree(t: WorktreeTools, path: string): Promise<void> {
  const r = await t.exec(t.node, [t.safeRemove, path, '--worktree', '--force'], { env: t.nodeEnv ? { ...t.env, ...t.nodeEnv } : t.env });
  if (r.code !== 0) throw new Error(`safe-remove couldn't remove ${path}: ${(r.stderr || r.stdout).trim().slice(-500)}`);
}

/**
 * Deletes ONE local branch of a multi-repo job, by its exact name (`work-loop/<job>`: nothing else is accepted), in the repo's
 * own checkout. Nothing is looked for: no listing, no pattern, no prune. `git branch -D` itself refuses a branch a worktree
 * still has checked out, which is the third of the design's conditions; its refusal comes back as `why`. A branch that is
 * already gone is not an error and not a deletion.
 */
export async function deleteJobBranch(exec: Exec, repoPath: string, jobId: string, branch: string): Promise<{ deleted: boolean; why?: string }> {
  if (branch !== `work-loop/${jobId}`) throw new Error(`won't delete ${branch}: only the job's own work-loop/${jobId} branch is deleted`);
  const there = await exec('git', ['rev-parse', '--verify', '-q', `refs/heads/${branch}`], { cwd: repoPath });
  if (there.code !== 0) return { deleted: false };
  const r = await exec('git', ['branch', '-D', branch], { cwd: repoPath });
  if (r.code === 0) return { deleted: true };
  return { deleted: false, why: ((r.stderr || r.stdout).trim().split(/\r?\n/)[0] ?? '').slice(0, 300) };
}

/**
 * Moves the job's branch onto a fresh fetch of another trunk. Only before the build, when the branch holds no work:
 * the handover files are ignored by git, so they stay.
 */
export async function moveBase(exec: Exec, repo: string, w: Workspace, trunk: string, remote = 'origin'): Promise<Workspace> {
  const baseCommit = await fetchTrunk(exec, repo, trunk, remote);
  await run(exec, 'git', ['reset', '--hard', baseCommit], w.worktree);
  return { ...w, baseBranch: trunk, baseCommit };
}

/**
 * The reviewer's own worktree: a clean, detached checkout of the job's branch, with none of the job's handover
 * files, set up like any new worktree. The app commits what the builder left first, so the reviewer sees all of it.
 * `fresh` (a new review session) replaces the folder with a new worktree; a resumed reviewer keeps its findings so
 * far.
 */
export async function prepareReviewWorktree(t: WorktreeTools, w: Workspace, path: string, fresh: boolean): Promise<void> {
  await reviewCopy(t, w, path, fresh);
  mkdirSync(join(path, HANDOVER_DIR), { recursive: true });
}

/**
 * A multi-repo job's review (docs/multi-repo.md, option C): the plain folder `folder` (`reviewFolderOf`) holding its own
 * `.work-loop/` and one detached worktree per repo, `<folder>/<repo>/`, of that repo's committed work. Every repo's work is
 * committed first, as a single repo's is. `rows` are the job's rows, the primary first; `toolsFor` gives each repo's own
 * setup and safe-remove. Each copy is replaced when `fresh`, through safe-remove one at a time, never the folder.
 */
export async function prepareReviewWorktrees(
  toolsFor: (w: Workspace) => WorktreeTools,
  rows: Workspace[],
  folder: string,
  fresh: boolean,
): Promise<void> {
  const primary = rows.find((r) => r.repo === undefined);
  if (!primary) throw new Error("the job has no primary workspace to review");
  mkdirSync(folder, { recursive: true });
  for (const w of rows) await reviewCopy(toolsFor(w), w, reviewCopyOf(primary, w), fresh);
  mkdirSync(join(folder, HANDOVER_DIR), { recursive: true });
}

async function reviewCopy(t: WorktreeTools, w: Workspace, path: string, fresh: boolean): Promise<void> {
  await commitWork(t.exec, w, 'review');
  const head = await run(t.exec, 'git', ['rev-parse', 'HEAD'], w.worktree);
  if (existsSync(path) && fresh) await removeWorktree(t, path);
  if (!existsSync(path)) {
    await run(t.exec, 'git', ['worktree', 'add', '--detach', path, head], w.worktree);
    await runSetup(t, path);
  }
}

/**
 * Commits whatever is uncommitted in the job's worktree (outside the handover folder, which git ignores) as a work in
 * progress, so the reviewer sees it all, or a hand off keeps it. Returns whether it committed anything.
 */
export async function commitWork(exec: Exec, w: Workspace, why: 'review' | 'hand off'): Promise<boolean> {
  await run(exec, 'git', ['add', '-A'], w.worktree);
  if ((await run(exec, 'git', ['status', '--porcelain'], w.worktree)) === '') return false;
  await run(exec, 'git', ['commit', '-m', `Work in progress, committed by ARIADNE for ${why}`], w.worktree);
  return true;
}

/** The worktree's HEAD commit. */
export async function branchHead(exec: Exec, w: Workspace): Promise<string> {
  return run(exec, 'git', ['rev-parse', 'HEAD'], w.worktree);
}

/** The most an untracked file is read for, counting its lines. A bigger one counts as its size in lines at 40 bytes each. */
const UNTRACKED_READ_MAX = 2_000_000;

/**
 * What the worktree changed against the job's base commit: tracked files by `git diff --numstat <base>` (committed and
 * uncommitted alike, no rename detection so a rename is a delete and an add), plus untracked files not ignored by git
 * (the handover folder is, through info/exclude), their lines counted by reading them. Binary files count 0 lines. Lock
 * and generated files are left out of the measure. This is the one diff measure: nothing else counts a diff.
 */
export async function measureWork(exec: Exec, w: Workspace, limits: SizeLimits): Promise<SizeMeasure> {
  const tracked = parseNumstat(await run(exec, 'git', ['diff', '--numstat', '--no-renames', w.baseCommit], w.worktree));
  const untracked = (await run(exec, 'git', ['ls-files', '--others', '--exclude-standard', '-z'], w.worktree)).split('\0').filter((f) => f !== '');
  const changes: FileChange[] = [...tracked];
  for (const path of untracked) {
    if (changes.some((c) => c.path === path)) continue;
    changes.push({ path, added: untrackedLines(join(w.worktree, path)), deleted: 0 });
  }
  return measureDiff(changes, limits);
}

/**
 * Every file the worktree changes against the job's base commit, as repo-relative paths with `/` separators: tracked files
 * by `git diff --name-only <base>` (committed and uncommitted, no rename detection so a rename names both paths), plus
 * untracked files git doesn't ignore. Lock and generated files are NOT left out here: the risk tier (src/core/risk.ts) is
 * decided by paths, and a lock file is a path that changes. Never counts lines; the tier does not look at size.
 */
export async function changedFiles(exec: Exec, w: Workspace): Promise<string[]> {
  const split = (out: string): string[] => out.split('\0').filter((f) => f !== '');
  const tracked = split(await run(exec, 'git', ['diff', '--name-only', '--no-renames', '-z', w.baseCommit], w.worktree));
  const untracked = split(await run(exec, 'git', ['ls-files', '--others', '--exclude-standard', '-z'], w.worktree));
  return [...new Set([...tracked, ...untracked])];
}

function untrackedLines(file: string): number {
  try {
    const size = statSync(file).size;
    if (size > UNTRACKED_READ_MAX) return Math.ceil(size / 40);
    const text = readFileSync(file);
    if (text.includes(0)) return 0;
    const s = text.toString('utf8');
    return s === '' ? 0 : s.split('\n').length - (s.endsWith('\n') ? 1 : 0);
  } catch {
    return 0;
  }
}

/** Adds the handover folder to info/exclude, which all of a repo's worktrees share. */
async function excludeHandover(exec: Exec, worktree: string): Promise<void> {
  let common = await run(exec, 'git', ['rev-parse', '--git-common-dir'], worktree);
  if (!isAbsolute(common)) common = resolve(worktree, common);
  const file = join(common, 'info', 'exclude');
  const line = `/${HANDOVER_DIR}/`;
  const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (current.split(/\r?\n/).includes(line)) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${current === '' || current.endsWith('\n') ? '' : '\n'}${line}\n`);
}

/** The commit of a merge in progress in the worktree (MERGE_HEAD), or null. */
async function mergeHead(exec: Exec, worktree: string): Promise<string | null> {
  const r = await exec('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: worktree });
  return r.code === 0 && r.stdout.trim() !== '' ? r.stdout.trim() : null;
}

async function isAncestor(exec: Exec, worktree: string, commit: string, of: string): Promise<boolean> {
  return (await exec('git', ['merge-base', '--is-ancestor', commit, of], { cwd: worktree })).code === 0;
}

/**
 * Where the job's branch was before Bring up to date started its merge: a local ref, never pushed (only the job's
 * branch is), so Leave it as it was can put the branch back even after the step committed the merge.
 */
export function beforeUpdateRef(w: Workspace): string {
  return `refs/work-loop/${w.jobId}/before-update`;
}

async function readRef(exec: Exec, worktree: string, ref: string): Promise<string | null> {
  const r = await exec('git', ['rev-parse', '-q', '--verify', `${ref}^{commit}`], { cwd: worktree });
  return r.code === 0 && r.stdout.trim() !== '' ? r.stdout.trim() : null;
}

/**
 * Bring up to date, before its session: starts merging a fresh fetch of the trunk into the job's branch, without
 * committing, and returns the trunk commit being merged. Merge, never rebase: the branch is pushed with a PR open on it.
 * It never merges twice: a merge already in progress (a resumed step) is left as it is, with its resolutions so far,
 * and a trunk already in HEAD is not merged again. Conflicts are expected; the step settles them. Before it merges, it
 * marks where the branch was (`beforeUpdateRef`). The trunk comes from the repo's PR remote.
 */
export async function startMerge(exec: Exec, w: Workspace, remote = 'origin'): Promise<string> {
  const inProgress = await mergeHead(exec, w.worktree);
  if (inProgress !== null) return inProgress;
  const trunk = await fetchTrunk(exec, w.worktree, w.baseBranch, remote);
  if (await isAncestor(exec, w.worktree, trunk, 'HEAD')) return trunk;
  await run(exec, 'git', ['update-ref', beforeUpdateRef(w), 'HEAD'], w.worktree);
  const r = await exec('git', ['merge', '--no-ff', '--no-commit', trunk], { cwd: w.worktree });
  // Exit 1 with a merge in progress is a merge with conflicts; anything else, or no merge started, failed.
  if ((r.code !== 0 && r.code !== 1) || (await mergeHead(exec, w.worktree)) === null) {
    throw new Error(`couldn't start merging ${w.baseBranch} into ${w.branch}: ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
  }
  return trunk;
}

/** The merge is finished: none in progress, the trunk commit is in HEAD, and nothing is left uncommitted outside `.work-loop/`. */
export async function mergeDone(exec: Exec, w: Workspace, trunkCommit: string): Promise<boolean> {
  if ((await mergeHead(exec, w.worktree)) !== null) return false;
  if (!(await isAncestor(exec, w.worktree, trunkCommit, 'HEAD'))) return false;
  return (await run(exec, 'git', ['status', '--porcelain'], w.worktree)) === '';
}

/**
 * Pushes the job's own branch to the repo's PR remote (origin by default), by its full ref on both sides, with no
 * force. Refuses any branch but `work-loop/<job>`, and the trunk itself: nothing here pushes or merges the trunk.
 */
export async function pushJobBranch(exec: Exec, w: Workspace, remote = 'origin'): Promise<void> {
  if (!/^work-loop\/[\w-]+$/.test(w.branch) || w.branch === w.baseBranch) {
    throw new Error(`won't push ${w.branch}: only a job's own work-loop/<job> branch is pushed`);
  }
  if (!isPlainRemoteName(remote)) throw new Error(`won't push to "${remote}": it isn't a git remote's name`);
  const ref = `refs/heads/${w.branch}`;
  await run(exec, 'git', ['push', remote, `${ref}:${ref}`], w.worktree);
}

/**
 * Leave it as it was: undoes Bring up to date in the worktree. Aborts a merge in progress, then puts the job's branch
 * back where it was before the merge started (`beforeUpdateRef`), which also drops a merge the step committed before it
 * asked. It only moves the branch back along its own history, never anywhere else. Origin is untouched.
 */
export async function undoMerge(exec: Exec, w: Workspace): Promise<void> {
  if ((await mergeHead(exec, w.worktree)) !== null) await run(exec, 'git', ['merge', '--abort'], w.worktree);
  const before = await readRef(exec, w.worktree, beforeUpdateRef(w));
  if (before === null) return;
  if (!(await isAncestor(exec, w.worktree, before, 'HEAD'))) {
    throw new Error(`the branch has moved off where it was before the update (${before.slice(0, 12)}): undo it by hand`);
  }
  await run(exec, 'git', ['reset', '--hard', before], w.worktree);
  await endUpdate(exec, w);
}

/** Bring up to date is over (pushed, or left): forgets where the branch was before it. */
export async function endUpdate(exec: Exec, w: Workspace): Promise<void> {
  if ((await readRef(exec, w.worktree, beforeUpdateRef(w))) !== null) {
    await run(exec, 'git', ['update-ref', '-d', beforeUpdateRef(w)], w.worktree);
  }
}

/** Whether the worktree differs from the job's base: new commits, or uncommitted changes outside the handover folder. */
export async function hasChanges(exec: Exec, w: Workspace): Promise<boolean> {
  const head = await run(exec, 'git', ['rev-parse', 'HEAD'], w.worktree);
  if (head !== w.baseCommit) return true;
  const status = await run(exec, 'git', ['status', '--porcelain'], w.worktree);
  return status !== '';
}
