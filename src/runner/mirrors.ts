// Mirrors: other git remotes that receive what a repo's PR remote receives (repos.json `mirrors`, docs/mirrors.md).
// This is the only file that pushes to a mirror, and it only ever spells two pushes, from the two builders below:
//   - a job's own branch, by its full ref on both sides (`refs/heads/work-loop/<job>:refs/heads/work-loop/<job>`);
//   - the PR remote's trunk commit onto the mirror's trunk (`<sha>:refs/heads/<trunk>`), and only when the mirror's
//     trunk is an ancestor of that commit, so it is always a fast-forward.
// A plain push, so git itself refuses anything that isn't one. Nothing here forces a push, deletes a branch on a mirror or
// stores a login: git's own login is used, with its prompts off, and a failure comes back as a reason for the card.

import { GIT_NO_PROMPT, firstLine, isAuthFailure } from '../core/gitlogin.js';
import { isSha } from '../core/job.js';
import { maskSecrets } from '../core/secrets.js';
import { isPlainRemoteName } from '../core/tfs.js';
import type { Workspace } from '../store/store.js';
import type { Exec, ExecResult } from './exec.js';
import { fetchTrunk } from './repos.js';

/** One mirror's result for a branch push. `why` is git's first line, set when it didn't go. */
export interface MirrorPush {
  remote: string;
  ok: boolean;
  why?: string;
}

/**
 * One mirror's result for the trunk after a merge. `already`: its trunk is at the merged commit or beyond it, so nothing
 * was pushed. `diverged`: its trunk is not behind the merged commit, so nothing was pushed (and nothing will be forced).
 */
export interface MirrorTrunkResult {
  remote: string;
  state: 'pushed' | 'already' | 'diverged' | 'failed';
  why?: string;
}

const BRANCH = /^work-loop\/[\w-]+$/;
const TRUNK = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;

/** The arguments of the one push a job's branch gets on a mirror. Throws for any branch but `work-loop/<job>`, or a remote that isn't a plain name. */
export function branchPushArgs(remote: string, branch: string): string[] {
  if (!isPlainRemoteName(remote)) throw new Error(`won't push to "${remote}": it isn't a git remote's name`);
  if (!BRANCH.test(branch)) throw new Error(`won't push ${branch} to a mirror: only a job's own work-loop/<job> branch is pushed`);
  const ref = `refs/heads/${branch}`;
  return ['push', remote, `${ref}:${ref}`];
}

/** The arguments of the one push the trunk gets on a mirror: a commit onto the trunk's ref. Throws for anything that isn't a sha, a plain trunk name or a plain remote. */
export function trunkPushArgs(remote: string, sha: string, trunk: string): string[] {
  if (!isPlainRemoteName(remote)) throw new Error(`won't push to "${remote}": it isn't a git remote's name`);
  if (!isSha(sha)) throw new Error(`won't push ${sha}: it isn't a commit sha`);
  if (!TRUNK.test(trunk) || trunk.includes('..') || trunk.endsWith('/') || trunk.endsWith('.lock')) throw new Error(`won't push to "${trunk}": it isn't a branch name`);
  return ['push', remote, `${sha}:refs/heads/${trunk}`];
}

function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, ...GIT_NO_PROMPT };
}

/**
 * Why a git command failed, in one line for a card: git's first line (not its `To <url>` header), a login failure said
 * as one, and any secret in it hidden.
 */
export function whyOf(remote: string, result: ExecResult | Error): string {
  const text = result instanceof Error ? result.message : (result.stderr || result.stdout);
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  const line = firstLine(lines.find((l) => !/^To\s/.test(l.trim())) ?? lines[0] ?? '') || (result instanceof Error ? 'git could not run' : `git exited with code ${result.code}`);
  const said = maskSecrets(line, '[hidden]').text;
  return isAuthFailure(text) ? `git has no working login for ${remote}: ${said}` : said;
}

async function git(exec: Exec, cwd: string, args: string[]): Promise<ExecResult | Error> {
  try {
    return await exec('git', args, { cwd, env: gitEnv() });
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

/**
 * Pushes the job's branch to each mirror, one push each, and returns every result apart: one mirror failing never stops
 * the next. With no mirrors it makes no git call at all.
 */
export async function mirrorBranch(exec: Exec, w: Pick<Workspace, 'worktree' | 'branch'>, mirrors: readonly string[]): Promise<MirrorPush[]> {
  const out: MirrorPush[] = [];
  for (const remote of mirrors) {
    let args: string[];
    try {
      args = branchPushArgs(remote, w.branch);
    } catch (err) {
      out.push({ remote, ok: false, why: err instanceof Error ? err.message : String(err) });
      continue;
    }
    const r = await git(exec, w.worktree, args);
    out.push(!(r instanceof Error) && r.code === 0 ? { remote, ok: true } : { remote, ok: false, why: whyOf(remote, r) });
  }
  return out;
}

/**
 * After a merge: fetches the PR remote's trunk, and for each mirror fetches its trunk and compares. A mirror whose trunk
 * is an ancestor of the PR remote's gets that commit pushed onto its trunk (a fast-forward by construction); one already
 * at it or beyond it gets nothing; any other is `diverged` and gets nothing. Results are separate per mirror. With no
 * mirrors it makes no git call at all. A mirror's trunk is fetched into its own remote-tracking ref (local only), so a
 * diverged one is seen, never overwritten on the mirror, and no other fetch in the checkout can change what is read.
 */
export async function followTrunk(
  exec: Exec,
  repoPath: string,
  prRemote: string,
  trunk: string,
  mirrors: readonly string[],
): Promise<MirrorTrunkResult[]> {
  if (mirrors.length === 0) return [];
  let prSha: string;
  try {
    prSha = await fetchTrunk(exec, repoPath, trunk, prRemote);
  } catch (err) {
    const why = `couldn't read ${prRemote}'s ${trunk}: ${whyOf(prRemote, err instanceof Error ? err : new Error(String(err)))}`;
    return mirrors.map((remote) => ({ remote, state: 'failed' as const, why }));
  }
  if (!isSha(prSha)) {
    return mirrors.map((remote) => ({ remote, state: 'failed' as const, why: `${prRemote}'s ${trunk} isn't at a commit` }));
  }
  const out: MirrorTrunkResult[] = [];
  for (const remote of mirrors) out.push(await followOne(exec, repoPath, remote, trunk, prSha));
  return out;
}

async function followOne(exec: Exec, repoPath: string, remote: string, trunk: string, prSha: string): Promise<MirrorTrunkResult> {
  const failed = (why: string): MirrorTrunkResult => ({ remote, state: 'failed', why });
  let args: string[];
  try {
    args = trunkPushArgs(remote, prSha, trunk);
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
  // Read into the mirror's own remote-tracking ref (as the PR remote's is), never FETCH_HEAD: every fetch in this checkout
  // rewrites FETCH_HEAD, so another job's start or a deploy could land between the fetch and the read.
  let mirrorSha: string;
  try {
    mirrorSha = await fetchTrunk(exec, repoPath, trunk, remote);
  } catch (err) {
    return failed(whyOf(remote, err instanceof Error ? err : new Error(String(err))));
  }
  if (!isSha(mirrorSha)) return failed(`couldn't read ${remote}'s ${trunk}`);
  if (mirrorSha.toLowerCase() === prSha.toLowerCase()) return { remote, state: 'already' };

  const behind = await git(exec, repoPath, ['merge-base', '--is-ancestor', mirrorSha, prSha]);
  if (behind instanceof Error || (behind.code !== 0 && behind.code !== 1)) return failed(whyOf(remote, behind));
  if (behind.code === 0) {
    const pushed = await git(exec, repoPath, args);
    return !(pushed instanceof Error) && pushed.code === 0 ? { remote, state: 'pushed' } : failed(whyOf(remote, pushed));
  }
  // Not behind: either the mirror is already ahead of the merge (nothing to do) or the two have diverged (nothing pushed).
  const ahead = await git(exec, repoPath, ['merge-base', '--is-ancestor', prSha, mirrorSha]);
  if (!(ahead instanceof Error) && ahead.code === 0) return { remote, state: 'already' };
  return { remote, state: 'diverged' };
}
