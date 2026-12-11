// A git worktree per job, on its own branch. The handover files live in it, in a folder git ignores through
// the repo's .git/info/exclude, so ticket content never reaches a commit and the repo's .gitignore is untouched.

import { existsSync, mkdirSync, readFileSync, appendFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Workspace } from '../store/store.js';
import { type Exec, run } from './exec.js';
import { fetchTrunk } from './repos.js';

export const HANDOVER_DIR = '.work-loop';

/** A new worktree on branch work-loop/<job>, from a fresh fetch of the trunk. */
export async function createWorktree(exec: Exec, repo: string, worktree: string, jobId: string, trunk: string): Promise<Workspace> {
  const baseCommit = await fetchTrunk(exec, repo, trunk);
  const branch = `work-loop/${jobId}`;
  mkdirSync(dirname(worktree), { recursive: true });
  await run(exec, 'git', ['worktree', 'add', '-b', branch, worktree, baseCommit], repo);
  await excludeHandover(exec, worktree);
  mkdirSync(join(worktree, HANDOVER_DIR), { recursive: true });
  return { jobId, worktree, branch, baseBranch: trunk, baseCommit };
}

/**
 * Moves the job's branch onto a fresh fetch of another trunk. Only before the build, when the branch holds no work:
 * the handover files are ignored by git, so they stay.
 */
export async function moveBase(exec: Exec, repo: string, w: Workspace, trunk: string): Promise<Workspace> {
  const baseCommit = await fetchTrunk(exec, repo, trunk);
  await run(exec, 'git', ['reset', '--hard', baseCommit], w.worktree);
  return { ...w, baseBranch: trunk, baseCommit };
}

/**
 * The reviewer's own worktree: a clean, detached checkout of the job's branch, with none of the job's handover
 * files. The app commits what the builder left first, so the reviewer sees all of it. `fresh` (a new review session)
 * wipes the folder; a resumed reviewer keeps its findings so far.
 */
export async function prepareReviewWorktree(exec: Exec, w: Workspace, path: string, fresh: boolean): Promise<void> {
  await run(exec, 'git', ['add', '-A'], w.worktree);
  if ((await run(exec, 'git', ['status', '--porcelain'], w.worktree)) !== '') {
    await run(exec, 'git', ['commit', '-m', 'Work in progress, committed by the work-loop app for review'], w.worktree);
  }
  const head = await run(exec, 'git', ['rev-parse', 'HEAD'], w.worktree);
  if (!existsSync(path)) {
    await run(exec, 'git', ['worktree', 'add', '--detach', path, head], w.worktree);
  } else if (fresh) {
    await run(exec, 'git', ['checkout', '--detach', '--force', head], path);
    await run(exec, 'git', ['clean', '-fdx'], path);
  }
  mkdirSync(join(path, HANDOVER_DIR), { recursive: true });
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

/** Whether the worktree differs from the job's base: new commits, or uncommitted changes outside the handover folder. */
export async function hasChanges(exec: Exec, w: Workspace): Promise<boolean> {
  const head = await run(exec, 'git', ['rev-parse', 'HEAD'], w.worktree);
  if (head !== w.baseCommit) return true;
  const status = await run(exec, 'git', ['status', '--porcelain'], w.worktree);
  return status !== '';
}
