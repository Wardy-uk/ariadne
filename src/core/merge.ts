// Merge from ARIADNE, pure: whether a job's PR may be merged now, and if not, why in words; when Merge when checks
// pass is on offer; and the one question Nick answers before a merge. The machine refuses a merge on the same rule,
// so the button and the machine can't disagree.

import { type Job, type PrMerge, isGitHubPr, prNumberOf } from './job.js';
import { extraNamed, extrasOf, prOf, repoMerged, slotOfName } from './multirepo.js';

/** The job is at its open PR with nothing on it: no step, not cleared. */
export function atOpenPr(job: Job): boolean {
  return job.stage === 'pr' && job.prUrl !== null && job.step === null && !job.running && job.cleared === null;
}

interface Block {
  reason: string;
  /** Only the required checks are still running: Merge when checks pass is on offer. */
  pending: boolean;
  /** Merge when checks pass gives up on this: a failed check, a conflict, a draft, or a PR closed or merged. */
  givesUp: boolean;
}

const block = (reason: string, more: Partial<Block> = {}): Block => ({ reason, pending: false, givesUp: false, ...more });

/** A job across repos merges its PRs in order, all of them, with Merge all (MR8): no single Merge is offered for it. */
export const MERGE_ALL_ONLY = 'A job across repos merges all its PRs in order: use Merge all';

/** One repo's PR as the merge rules read it: the job's own fields for a single-repo job and a primary, an extra's slot for an extra. */
interface PrView {
  url: string | null;
  read: PrMerge | null;
  merging: boolean;
  trunk: string;
  /** A repo of a job across repos whose PR is not on GitHub: ARIADNE can't merge it, so only a conflict holds it back. */
  byHand: boolean;
}

function primaryView(job: Job): PrView {
  return { url: job.prUrl, read: job.prMerge, merging: (job.merging ?? null) !== null, trunk: job.baseBranch, byHand: false };
}

function blockOfView(job: Job, v: PrView): Block | null {
  if (!(v.url !== null && (job.stage === 'pr' || job.step === 'update'))) return block('No PR is open');
  if (job.step !== null || job.running) return block(`${job.step ?? 'A step'} is on the job: wait for it to end`);
  if (job.cleared !== null) return block('The job is cleared from the board');
  if (!v.byHand && !isGitHubPr(v.url)) return block('Only a GitHub PR merges from ARIADNE: open it on its own page');
  if (v.merging) return block('Merging…');
  const read = v.read;
  if (v.byHand) {
    // Merged by the owner in the PR's own host: all ARIADNE can check is that it doesn't conflict, by the last read.
    return read?.state === 'conflicts' ? block(`Conflicts with ${v.trunk}: Bring up to date first`, { givesUp: true }) : null;
  }
  if (read === null) return block('Reading the PR…');
  const pr = read.pr ?? null;
  // A read made before Merge came has no PR state or checks: it is read again before anything is enabled.
  if (pr === null) return block('Reading the PR…');
  if (pr === 'merged') return block('The PR is already merged on GitHub', { givesUp: true });
  if (pr === 'closed') return block('The PR is closed on GitHub', { givesUp: true });
  if (pr === 'draft') return block('Draft PR: mark it ready on GitHub first', { givesUp: true });
  if (read.state === 'conflicts') return block(`Conflicts with ${v.trunk}: Bring up to date first`, { givesUp: true });
  if (read.state === 'unknown') return block('GitHub is still working out whether it can merge');
  const checks = read.checks ?? null;
  if (checks === null) return block("Couldn't read the PR's checks: refresh to read them again");
  const [first, ...more] = checks.failed;
  if (first !== undefined) return block(`CI failed: ${first}${more.length > 0 ? ` (+${more.length} more)` : ''}`, { givesUp: true });
  if (checks.pending.length > 0) {
    return block(`CI running (${checks.total - checks.pending.length} of ${checks.total} checks)`, { pending: true });
  }
  return null;
}

function blockOf(job: Job): Block | null {
  if (extrasOf(job).length > 0) return block(MERGE_ALL_ONLY);
  return blockOfView(job, primaryView(job));
}

/** The view of one repo of a job across repos: `repo` null is the primary's. Null for an extra the job doesn't have. */
function repoView(job: Job, repo: string | null): PrView | null {
  if (repo === null) return { ...primaryView(job), byHand: job.prUrl !== null && !isGitHubPr(job.prUrl) };
  const x = extraNamed(job, repo);
  if (x === null) return null;
  const pr = prOf(job, repo);
  return { url: pr.url, read: pr.merge, merging: pr.merging !== null, trunk: x.baseBranch, byHand: pr.url !== null && !isGitHubPr(pr.url) };
}

/**
 * Null when one repo's PR of a job across repos may merge now (the same rules as `mergeBlock`, on that repo's own read), else why in words.
 * A repo already merged is its own answer. A PR not on GitHub (TFS, Azure DevOps) can't be merged by ARIADNE: only a conflict is a block.
 */
export function repoMergeBlock(job: Job, repo: string | null): string | null {
  return repoBlockOf(job, repo)?.reason ?? null;
}

function repoBlockOf(job: Job, repo: string | null): Block | null {
  const v = repoView(job, repo);
  if (v === null) return block('The job has no such repo');
  if (repoMerged(job, repo)) return block('The PR is already merged', { givesUp: true });
  return blockOfView(job, v);
}

/**
 * Merge all's preflight (docs/multi-repo.md): the first repo, in merge order, whose PR can't merge, as "beta: CI failed: build", or null
 * when every repo not yet merged can. One name refuses the whole action before anything merges. `arming` (Merge when checks pass): a repo
 * whose required checks are still running is allowed, as it is for one PR; anything else still refuses.
 */
export function mergeAllBlock(job: Job, primary: string, order: readonly string[], arming = false): string | null {
  if (extrasOf(job).length === 0) return 'Only a job across repos merges all its PRs';
  for (const name of order) {
    const slot = slotOfName(primary, name);
    if (repoMerged(job, slot)) continue;
    const b = repoBlockOf(job, slot);
    if (b === null || (arming && b.pending)) continue;
    return `${name}: ${b.reason}`;
  }
  return null;
}

/** The first repo (in `order`) whose PR is not merged: where the chain is, or null when every one has merged. */
export function nextToMerge(job: Job, primary: string, order: readonly string[]): string | null {
  return order.find((name) => !repoMerged(job, slotOfName(primary, name))) ?? null;
}

/** What advancing the chain does with a repo: merge it now, wait (its checks are running and the chain is armed), or stop and say why. */
export type ChainStepNow = { do: 'merge' } | { do: 'wait' } | { do: 'by-hand' } | { do: 'stop'; reason: string };

/**
 * What the chain does with one unmerged repo whose turn it is. `armed` waits for running checks; anything else that blocks stops the chain
 * (a conflict, a failed check, a draft or closed PR, a step on the job). A PR on another host is the owner's to merge: the chain waits for it.
 */
export function chainStepNow(job: Job, repo: string | null, armed: boolean): ChainStepNow {
  const v = repoView(job, repo);
  if (v === null) return { do: 'stop', reason: 'the job has no such repo' };
  if (v.merging) return { do: 'wait' };
  const b = blockOfView(job, v);
  if (v.byHand) return b === null ? { do: 'by-hand' } : { do: 'stop', reason: b.reason };
  if (b === null) return { do: 'merge' };
  if (armed && b.pending && !b.givesUp) return { do: 'wait' };
  return { do: 'stop', reason: b.reason };
}

/**
 * Null when the PR may be merged now: a GitHub PR, open (not a draft), read mergeable, every required check passed (a
 * PR with no required checks counts as passed), at the PR with no step and no merge going. Otherwise why not, in words.
 */
export function mergeBlock(job: Job): string | null {
  return blockOf(job)?.reason ?? null;
}

/** Only the required checks hold the merge back, and they are still running: Merge when checks pass is on offer. */
export function checksPending(job: Job): boolean {
  return blockOf(job)?.pending === true;
}

/** Merge when checks pass gives up: a required check failed, a conflict, or the PR is a draft, closed or merged. */
export function mergeGivesUp(job: Job): string | null {
  const b = blockOf(job);
  return b?.givesUp ? b.reason : null;
}

/**
 * What follows the merge, from the repo's settings (repos.json), as the deploy after the merge will do it: `none` for
 * deploy after merge off or no recipe; `auto` deploys at once; `card` asks first. `restart`: the recipe ends by
 * restarting ARIADNE.
 */
export interface MergeFollow {
  mode: 'auto' | 'card' | 'none';
  repo: string;
  restart: boolean;
}

/** "then restart ARIADNE", "then deploy neuro", "then ask whether to deploy neuro", or that nothing is deployed. */
export function followLine(f: MergeFollow): string | null {
  if (f.mode === 'none') return null;
  const what = f.restart ? 'restart ARIADNE' : `deploy ${f.repo}`;
  return f.mode === 'auto' ? `then ${what}` : `then ask whether to ${what}`;
}

/**
 * The one confirmation before a merge: "Merge PR #20 into main, then restart ARIADNE?", naming the PR, the trunk and
 * what follows. `whenChecksPass`: the question for arming Merge when checks pass.
 */
export function mergeQuestion(input: { prUrl: string; trunk: string; follow: MergeFollow; whenChecksPass?: boolean }): string {
  const n = prNumberOf(input.prUrl);
  const pr = n === null ? 'this PR' : `PR #${n}`;
  const when = input.whenChecksPass ? ' once its checks pass' : '';
  const then = followLine(input.follow);
  return then === null ? `Merge ${pr} into ${input.trunk}${when}? Nothing is deployed after.` : `Merge ${pr} into ${input.trunk}${when}, ${then}?`;
}
