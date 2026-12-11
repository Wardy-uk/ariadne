// A git worktree per job, on its own branch. The handover files live in it, in a folder git ignores through
// the repo's .git/info/exclude, so ticket content never reaches a commit and the repo's .gitignore is untouched.

import { existsSync, mkdirSync, readFileSync, appendFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Workspace } from '../store/store.js';
import { type Exec, run } from './exec.js';

export const HANDOVER_DIR = '.work-loop';

export async function createWorktree(exec: Exec, repo: string, worktree: string, jobId: string): Promise<Workspace> {
  const baseCommit = await run(exec, 'git', ['rev-parse', 'HEAD'], repo);
  const baseBranch = await run(exec, 'git', ['rev-parse', '--abbrev-ref', 'HEAD'], repo);
  const branch = `work-loop/${jobId}`;
  mkdirSync(dirname(worktree), { recursive: true });
  await run(exec, 'git', ['worktree', 'add', '-b', branch, worktree, baseCommit], repo);
  await excludeHandover(exec, worktree);
  mkdirSync(join(worktree, HANDOVER_DIR), { recursive: true });
  return { jobId, worktree, branch, baseBranch, baseCommit };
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
