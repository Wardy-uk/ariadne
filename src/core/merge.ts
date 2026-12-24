// Merge from ARIADNE, pure: whether a job's PR may be merged now, and if not, why in words; when Merge when checks
// pass is on offer; and the one question Nick answers before a merge. The machine refuses a merge on the same rule,
// so the button and the machine can't disagree.

import { type Job, hasOpenPr, isGitHubPr, prNumberOf } from './job.js';
import { extrasOf } from './multirepo.js';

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

/** A job across repos merges its PRs in order, all of them: the chain is a later part's (MR8), so no single merge is offered meanwhile. */
export const MERGE_ALL_LATER = "A job across repos merges all its PRs in order: that isn't built yet, so merge them on their own pages";

function blockOf(job: Job): Block | null {
  if (extrasOf(job).length > 0) return block(MERGE_ALL_LATER);
  if (!hasOpenPr(job)) return block('No PR is open');
  if (job.step !== null || job.running) return block(`${job.step ?? 'A step'} is on the job: wait for it to end`);
  if (job.cleared !== null) return block('The job is cleared from the board');
  if (!isGitHubPr(job.prUrl)) return block('Only a GitHub PR merges from ARIADNE: open it on its own page');
  if ((job.merging ?? null) !== null) return block('Merging…');
  const read = job.prMerge;
  if (read === null) return block('Reading the PR…');
  const pr = read.pr ?? null;
  // A read made before Merge came has no PR state or checks: it is read again before anything is enabled.
  if (pr === null) return block('Reading the PR…');
  if (pr === 'merged') return block('The PR is already merged on GitHub', { givesUp: true });
  if (pr === 'closed') return block('The PR is closed on GitHub', { givesUp: true });
  if (pr === 'draft') return block('Draft PR: mark it ready on GitHub first', { givesUp: true });
  if (read.state === 'conflicts') return block(`Conflicts with ${job.baseBranch}: Bring up to date first`, { givesUp: true });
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
