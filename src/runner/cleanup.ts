// Clean-up of a multi-repo job's workspaces and branches (D41, MR4; docs/multi-repo.md, "Clean-up"). Everything here comes
// from the job's OWN stored rows, never from a scan: no listing of worktrees or branches, no pattern, no `git worktree
// prune`, no `git clean`. A single-repo job never comes here (the runner keeps its own two-path removal for it).

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { type Job, isHandedOff } from '../core/job.js';
import { extrasOf } from '../core/multirepo.js';
import type { Workspace } from '../store/store.js';
import type { Exec } from './exec.js';
import { realKey } from './repos.js';
import { deleteJobBranch, folderNameOf, jobFolderOf, reviewCopyOf, reviewFolderOf } from './worktree.js';

/** What clean-up needs from the runner: its git, its one way of removing a worktree, and where to say what happened. */
export interface CleanupPorts {
  exec: Exec;
  /** Removes one worktree through safe-remove (`removeQuietly`): a failure is told, never thrown. */
  remove(path: string, repoPath: string): Promise<void>;
  notify(text: string): void;
}

/**
 * Why a repo's local branch must stay, or null when it may be deleted: the job made it (recorded), ARIADNE never pushed it
 * (no push recorded and no PR for that repo), the job was not handed off, and its worktree is gone. The fourth condition of
 * the design, that no OTHER worktree uses it, is git's own refusal in `deleteJobBranch`.
 */
export function keepBranchWhy(job: Job, row: Workspace): string | null {
  if (isHandedOff(job)) return 'the job was handed off: its branches are the hand off';
  if (row.made !== true) return 'the job is not recorded as having made it';
  if (row.pushed === true) return 'ARIADNE pushed it';
  const pr = row.repo === undefined ? job.prUrl : (extrasOf(job).find((x) => x.name === row.repo)?.pr?.url ?? null);
  if (pr) return 'it has a PR';
  if (existsSync(row.worktree)) return 'its worktree is still there';
  return null;
}

/**
 * Removes every repo of the job, in the order of its rows (the primary first): the repo's review copy, then its worktree,
 * each through safe-remove, one at a time; then its local branch if `keepBranchWhy` allows. Never the job folder, never the
 * review folder, never a main checkout or a path that resolves to one, never a path the rows don't name. A row still
 * `creating` (a crash, or a setup that failed) is cleaned the same way: what is not there is skipped.
 */
export async function cleanJobRepos(p: CleanupPorts, job: Job, rows: Workspace[]): Promise<void> {
  const primary = rows.find((r) => r.repo === undefined);
  if (!primary) return;
  const never = [job.repoPath, ...rows.map((r) => r.repoPath ?? job.repoPath), jobFolderOf(primary), reviewFolderOf(primary)].map(realKey);
  // A path is this job's only where MR2 put it: a repo's worktree at <job folder>/<repo>, its review copy at <review folder>/<repo>.
  const ours = (row: Workspace, path: string, folder: string): boolean => {
    const key = realKey(path);
    return key === realKey(join(folder, folderNameOf(row))) && !never.includes(key);
  };
  for (const row of rows) {
    const repoPath = row.repoPath ?? job.repoPath;
    for (const [path, folder] of [[reviewCopyOf(primary, row), reviewFolderOf(primary)], [row.worktree, jobFolderOf(primary)]] as const) {
      if (ours(row, path, folder)) await p.remove(path, repoPath);
      else p.notify(`won't remove ${path}: it is not one of this job's worktrees`);
    }
    if (keepBranchWhy(job, row) !== null) continue;
    try {
      const r = await deleteJobBranch(p.exec, repoPath, job.id, row.branch);
      if (r.deleted) p.notify(`deleted ${row.branch} in ${repoPath}: never pushed`);
      else if (r.why) p.notify(`kept ${row.branch} in ${repoPath}: ${r.why}`);
    } catch (err) {
      p.notify(`couldn't delete ${row.branch} in ${repoPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
