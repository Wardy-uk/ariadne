// What the board and the job screen show, worked out from the jobs. Pure, so the window's React code only draws
// it. "Waits on you" comes only from waitsOnYou(job); this file says what each wait asks.

import { partialHeld, partialLine, partialOf, unmetOf, unverifiedOf } from '../core/delivery.js';
import {
  type ApprovePhaseWait,
  type BudgetWait,
  type CreateRemoteWait,
  type DataRequestWait,
  type Deploy,
  type JiraWrite,
  type Job,
  type MirrorIssue,
  type PendingApproval,
  type PrDraft,
  type SizeLimitWait,
  type Stage,
  type StepName,
  deployQuestion,
  deployWaits,
  conflictOf,
  holdOn,
  isAnswered,
  isApprovedAnswer,
  isHandedOff,
  isGitHubPr,
  isPlainKind,
  isTriaged,
  mirrorIssuesOf,
  mirrorLine,
  nextJiraWrite,
  prStillOpen,
  restartHeld,
  shortSha,
  waitsOnYou,
} from '../core/job.js';
import { budgetShort } from '../core/budget.js';
import { ownCostsOf } from '../core/cost.js';
import { dataWaitLine } from '../core/datacard.js';
import { diagnosisLine, realignLines } from '../core/deploy.js';
import { OPENING_PR_REFUSAL } from '../core/machine.js';
import { atOpenPr, checksPending, mergeBlock } from '../core/merge.js';
import { leanOf, leanWhyNot } from '../core/lean.js';
import { CHAIN_HELP, chainJiraNote, chainStopLine, deploysOf, extrasOf, repoConflictsOf } from '../core/multirepo.js';
import { type ModelSettings, type ModelStep, MODEL_SUGGESTIONS, isModelStep, modelFor, modelLine, retryOnOpusOffered } from '../core/models.js';
import { answeredLine, decidedOf, firstOpen } from '../core/questions.js';
import { type RiskTier, proposedLine, riskBadge, riskLine } from '../core/risk.js';
import { type SignInHold, signInLine } from '../core/signin.js';
import { repoTestsCardLines } from '../core/repotests.js';
import { WHOLE_JOB, breachLine, measureLine, sizeWhyLine } from '../core/size.js';
import { isOnPremTfs, isTfsCreatePrLink } from '../core/tfs.js';
import { itemTitle } from '../core/title.js';
import {
  CHEAP_CHECK_LABEL,
  DRAFT_NOTE,
  ESCALATION_FIELDS,
  type EscalationDraft,
  type EscalationKey,
  type Confidence,
  emptyEscalation,
  VERDICT_LABEL,
  type Verdict,
  verdictLine,
} from '../core/triage.js';

export { conflictOf };
import type { StepRun } from '../store/store.js';
import type { KnownRepo } from './request.js';

export const COLUMNS: { stage: Stage; label: string }[] = [
  { stage: 'queued', label: 'Queued' },
  { stage: 'understanding', label: 'Understanding' },
  { stage: 'plan', label: 'Plan' },
  { stage: 'building', label: 'Building' },
  { stage: 'review', label: 'Independent review' },
  { stage: 'pr', label: 'PR' },
  { stage: 'done', label: 'Done' },
];

/** One thing a job waits on Nick for. Each is answered on the card. */
export type WaitItem =
  | { kind: 'approval'; approval: PendingApproval }
  | { kind: 'question'; text: string }
  /**
   * An answer that asks Nick questions: the first open one with the step's recommended answer (null when it gave none), where it
   * stands (`position` of `total`) and what he has decided so far. Take it, answer differently, or Not now.
   */
  | FindingQuestionsItem
  | { kind: 'approve-plan' }
  | { kind: 'open-pr' }
  /** `findingsText`: findings.md as it stood when the re-check ended (cut), for the card's list; missing in a wait saved before it. */
  | { kind: 'findings-remain'; openFindings: number; findingsText?: string }
  | { kind: 'pr-found'; prUrl: string | null; branchPushed: boolean }
  | { kind: 'claim-first' }
  | { kind: 'repo-found'; repo: string; why: string }
  /** A single-ticket triage's code fix isn't certain of its repo: which one? `candidates` are repo names; Start there, or Not now. */
  | { kind: 'triage-repo'; candidates: string[]; why: string }
  | CreateRemoteWait
  | ApprovePhaseWait
  /** The work is past a size limit: Hand off (the default) or Carry on anyway. */
  | SizeLimitWait
  /** A step needs live data: SQL for a person to run, the result pasted back. A fix card has `request: 'fix'` (its own colour). */
  | DataRequestWait
  /** A budget limit paused the job: the card names it, what was spent and what is done; Continue (raises it) or Stop. */
  | BudgetWait
  /** `retryOnOpus`: the step failed twice on another model, so Retry on Opus is offered beside Resume. */
  | { kind: 'stopped'; reason: string; retryOnOpus?: boolean }
  /** The next Jira write, to approve or skip; or one that failed, to retry or skip. */
  | { kind: 'jira-write'; write: JiraWrite }
  /** The deploy after the merge: its card (Yes / Not now), or a failed run (Retry / Open log / Not now). */
  | { kind: 'deploy'; deploy: Deploy; repo?: string }
  /**
   * A job across repos' merge chain stopped (D41, MR8): "Merged 1 of 3. Stopped at beta: …", the honest gap in `help`, and
   * Retry from the repo it stopped at (Merge all again; it skips what has merged). Never on a single-repo job.
   */
  | { kind: 'chain-stopped'; line: string; help: string; repo: string; jira: string | null }
  /** A mirror remote didn't get the job's branch or the merged trunk, or its trunk has diverged: Retry (not for a diverged one) and Dismiss. */
  | { kind: 'mirror'; issue: MirrorIssue }
  /**
   * The job delivered less than its Done-when asked for (src/core/delivery.ts): a red card with the items not met, the claims that
   * didn't check out, and the two answers. `merged` is false while the PR is open (merging it is still Nick's, and lands the job
   * as Partial); `followUp` is false for a job that belongs to no project (there is nowhere to add the item).
   */
  | PartialItem
  /**
   * A tool's sign-in lapsed (or it isn't installed): "twg is signed out: sign in again", with Sign in. It stands in place
   * of the stop (claude, gh) or the failed Jira write (twg) it explains, which `on` holds for the panel's other answers.
   */
  | { kind: 'sign-in'; hold: SignInHold; on: { kind: 'stopped'; reason: string } | { kind: 'jira-write'; write: JiraWrite } };

/** The Partial card: what was left out, what couldn't be checked, and what Nick can do about it. */
export interface PartialItem {
  kind: 'partial';
  /** "Partial: 2 of 5 Done-when items are not met". */
  line: string;
  /** Each item not met (and any "stopped at" statement), one line each. */
  unmet: string[];
  /** Each met item whose named file or test is not in the PR's diff (or that names none): shown, never trusted. */
  unverified: string[];
  merged: boolean;
  followUp: boolean;
}

/** The card of a finding that asks Nick its questions, one at a time. */
export interface FindingQuestionsItem {
  kind: 'finding-questions';
  summary: string;
  /** The first open question, counted from 1, and how many there are. */
  position: number;
  total: number;
  question: string;
  recommended: string | null;
  /** The questions answered before it, in order. */
  decided: { question: string; answer: string; taken: boolean }[];
}

/** The card for a job's `finding-questions` wait: its first open question, or null when every one has an answer (the job is done then). */
export function findingQuestionsItem(job: Job, summary: string): FindingQuestionsItem | null {
  const list = job.questions ?? [];
  const at = firstOpen(list);
  const q = list[at];
  if (q === undefined) return null;
  return { kind: 'finding-questions', summary, position: at + 1, total: list.length, question: q.text, recommended: q.recommended, decided: decidedOf(list) };
}

/** What a stopped card says beside Retry on Opus. */
export const RETRY_ON_OPUS_LINE = 'This step has failed twice on another model. Retry on Opus runs it again on Opus, high.';

/** What the job waits on Nick for: empty exactly when waitsOnYou(job) is false. */
export function waitItems(job: Job): WaitItem[] {
  if (!waitsOnYou(job)) return [];
  const items: WaitItem[] = job.approvals.map((approval) => ({ kind: 'approval', approval }));
  if (job.waiting?.kind === 'finding-questions') {
    const card = findingQuestionsItem(job, job.waiting.summary);
    if (card !== null) items.push(card);
  } else if (job.waiting) items.push(job.waiting);
  if (job.stopped) {
    const stopped = { kind: 'stopped' as const, reason: job.stopped.reason, ...(retryOnOpusOffered(job) ? { retryOnOpus: true } : {}) };
    // A stop is held on claude or gh (never both: each stops the step it was running).
    const hold = holdOn(job, 'claude') ?? holdOn(job, 'gh');
    items.push(hold !== null ? { kind: 'sign-in', hold, on: stopped } : stopped);
  }
  const write = nextJiraWrite(job);
  if (write && (write.state === 'proposed' || write.state === 'failed')) {
    const item = { kind: 'jira-write' as const, write };
    const hold = write.state === 'failed' ? holdOn(job, 'twg') : null;
    items.push(hold !== null ? { kind: 'sign-in', hold, on: item } : item);
  }
  if (extrasOf(job).length === 0) {
    if (deployWaits(job) && job.deploy) items.push({ kind: 'deploy', deploy: job.deploy });
  } else {
    // A job across repos: the chain's stop, then each repo's own deploy that asks or failed (the primary's without a repo).
    const chain = job.chain ?? null;
    if (chain?.stopped) items.push({ kind: 'chain-stopped', line: chainStopLine(job, chain), help: CHAIN_HELP, repo: chain.stopped.repo, jira: chainJiraNote(job) });
    for (const { repo, deploy } of deploysOf(job)) {
      if (deploy.state === 'asking' || deploy.state === 'failed') items.push({ kind: 'deploy', deploy, ...(repo !== null ? { repo } : {}) });
    }
  }
  for (const issue of mirrorIssuesOf(job)) items.push({ kind: 'mirror', issue });
  const partial = partialHeld(job) ? partialOf(job) : null;
  if (partial !== null) {
    items.push({ kind: 'partial', line: partialLine(partial), unmet: unmetOf(partial), unverified: unverifiedOf(partial), merged: job.stage === 'done', followUp: job.project !== null && job.project !== undefined });
  }
  return items;
}

/**
 * What Waiting on you shows for a job the app is at work on just after Nick answered it, so the block he clicked stays
 * in its place instead of the next job's sliding into it; and a held restart, so he sees what it waits for. Never a
 * wait on Nick: not in `waitItems`, and never counted.
 */
export type AtWorkItem = { kind: 'opening-pr' } | { kind: 'pr-opened'; prUrl: string } | { kind: 'restart-held'; held: HeldRestart };

/** One running step a held restart waits on: its job (title and id, to open it), the step, and how long its run has run. */
export interface HeldStep {
  jobId: string;
  title: string;
  step: string;
  runMs: number;
}

/** A held restart: the commit, how long it has waited, what it waits on, and what Restart now would do. */
export interface HeldRestart {
  sha7: string;
  waitedMs: number;
  /** Every running step but the deploy's own job's, oldest job first. Live: a step that ends drops out. */
  steps: HeldStep[];
  /** Why Force restart now can't go now (a PR being opened), or null. */
  blocked: string | null;
}

/**
 * The job's held restart (its deploy's restart-self waiting for other jobs' steps), or null. `runs` are the running
 * jobs' step runs (the banner's), for each step's time so far; a job with none shows 0.
 */
export function heldRestartOf(job: Job, jobs: Job[], runs: StepRun[], now: number): HeldRestart | null {
  const d = job.deploy ?? null;
  if (d === null || !restartHeld(d) || job.cleared !== null) return null;
  const since = d.heldSince ?? null;
  const waitedMs = since === null ? 0 : Math.max(0, now - Date.parse(since));
  const running = jobs.filter((j) => j.running && j.id !== job.id && j.step !== null).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const steps = running.map((j): HeldStep => {
    const current = runs.filter((r) => r.jobId === j.id && r.endedAt === null).sort((a, b) => b.id - a.id)[0];
    return { jobId: j.id, title: itemTitle(j), step: STEP_NAMES[j.step as StepName], runMs: current ? Math.max(0, now - Date.parse(current.startedAt)) : 0 };
  });
  return {
    sha7: d.sha === null ? 'the merge' : shortSha(d.sha),
    waitedMs,
    steps,
    blocked: running.some((j) => j.step === 'open-pr') ? OPENING_PR_REFUSAL : null,
  };
}

/** The button's name on every card that restarts ARIADNE. */
export const FORCE_RESTART_LABEL = 'Force restart now';

/** "Force restart now (stops 2 running steps)". */
export function restartNowLabel(count: number): string {
  return `${FORCE_RESTART_LABEL} (stops ${count} running step${count === 1 ? '' : 's'})`;
}

/** The deploy card's Force restart now question: who will be running at restart isn't known yet, so no step is named. */
export const forceRestartQuestion =
  'Force restart now? The deploy runs, then ARIADNE stops any step still running (each comes back stopped with Resume, its work kept) and restarts.';

/** Restart to install's Force restart now question. */
export const forceInstallQuestion =
  'Force restart now? This stops the running steps (each comes back stopped with Resume, its work kept), then installs the update.';

/** Restart now's one question, naming every step it stops. */
export function restartNowQuestion(steps: HeldStep[]): string {
  const named = steps.map((s) => `${s.title} (${s.step}, ${formatDuration(s.runMs)})`).join('; ');
  return `Restart ARIADNE now? This stops: ${named}. Each comes back stopped with Resume, its work kept.`;
}

/** The held restart in a line: "Restart with 1a2b3c4 held: waiting for 2 steps · 6 min". */
export function heldLine(held: HeldRestart): string {
  const n = held.steps.length;
  return `Restart with ${held.sha7} held: waiting for ${n} step${n === 1 ? '' : 's'} · ${formatDuration(held.waitedMs)}`;
}

/** One panel in Waiting on you. */
export type StripItem = WaitItem | AtWorkItem;

/** How long a PR the app just opened shows its link in Waiting on you, unless Nick dismisses it first. */
export const PR_OPENED_SHOW_MS = 2 * 60_000;

/** The app is pushing the branch and opening the PR (Open the PR, Open the PR anyway, Start the PR step again). */
export function openingPr(job: Job): boolean {
  return job.cleared === null && job.step === 'open-pr' && job.running;
}

/**
 * The job's at-work panels: opening its PR, or the PR it opened in the last two minutes, unless dismissed, and only
 * while the job is still at its PR (merging included, so Merging… shows where Nick clicked). Once it leaves (merged
 * or cancelled, both Done) the panel goes: what still waits on Nick after the merge comes through `waitItems`. Also
 * its held restart, given the other jobs and their runs (`all`).
 */
export function atWorkItems(job: Job, now: number, dismissed: ReadonlySet<string> = new Set(), all?: { jobs: Job[]; runs: StepRun[] }): AtWorkItem[] {
  if (job.cleared !== null) return [];
  const held = heldRestartOf(job, all?.jobs ?? [job], all?.runs ?? [], now);
  if (held !== null) return [{ kind: 'restart-held', held }];
  if (openingPr(job)) return [{ kind: 'opening-pr' }];
  if (job.stage !== 'pr' || job.prUrl === null || job.prOpenedAt === null || dismissed.has(job.id)) return [];
  const age = now - Date.parse(job.prOpenedAt);
  return age >= 0 && age < PR_OPENED_SHOW_MS ? [{ kind: 'pr-opened', prUrl: job.prUrl }] : [];
}

/** A wait in a few words, for a card's badge, or an at-work panel's heading. */
export function waitLabel(item: StripItem): string {
  switch (item.kind) {
    case 'opening-pr':
      return 'Opening the PR…';
    case 'pr-opened':
      return 'PR opened';
    case 'restart-held':
      return heldLine(item.held);
    case 'approval':
      return 'Waiting on you: approval';
    case 'question':
      return 'Waiting on you: question';
    case 'finding-questions':
      return `Waiting on you: question ${item.position} of ${item.total}`;
    case 'approve-plan':
      return 'Waiting on you: plan';
    case 'open-pr':
      return 'Waiting on you: open the PR?';
    case 'findings-remain':
      return 'Waiting on you: findings';
    case 'pr-found':
      return 'Waiting on you: earlier PR';
    case 'claim-first':
      return 'Waiting on you: Jira claim, then the build';
    case 'repo-found':
      return 'Waiting on you: start in the repo found?';
    case 'triage-repo':
      return 'Waiting on you: which repo for the code fix?';
    case 'create-remote':
      if (item.state === 'creating') return 'Creating the remote…';
      return item.state === 'failed' ? 'Waiting on you: creating the remote failed' : 'Waiting on you: create the remote?';
    case 'size-limit':
      return 'Waiting on you: too big for ARIADNE?';
    case 'data-request':
      return `Waiting on you: ${dataWaitLine(item)}`;
    case 'budget':
      return `Waiting on you: budget reached (${budgetShort(item)})`;
    case 'approve-phase':
      if (item.state === 'adding') return 'Adding the phase…';
      return item.state === 'failed' ? 'Waiting on you: adding the phase failed' : 'Waiting on you: phase plan';
    case 'stopped':
      return 'Stopped';
    case 'jira-write':
      return item.write.state === 'failed' ? 'Waiting on you: Jira write failed' : 'Waiting on you: Jira write';
    case 'deploy':
      return item.deploy.state === 'failed' ? deployFailedLine(item.deploy) : `Waiting on you: ${deployQuestion(item.deploy)}`;
    case 'chain-stopped':
      return `Waiting on you: merge chain stopped at ${item.repo}`;
    case 'mirror':
      return mirrorLine(item.issue);
    case 'partial':
      return `Waiting on you: ${item.line}`;
    case 'sign-in':
      return signInLine(item.hold);
  }
}

/**
 * "Deploy failed: fast-forward: local changes in .claude/memory/mistakes.md": the failed step's name in the recipe and
 * its reason in one line, or the reason alone when it failed before step 1.
 */
export function deployFailedLine(d: Deploy): string {
  const step = d.steps.find((s) => s.state === 'failed');
  const reason = (d.error ?? step?.output ?? '').split(/\r?\n/)[0]?.trim() || 'no reason given';
  return `Deploy failed: ${step ? `${step.line}: ` : ''}${reason}`;
}

/** What the failed deployedSha check's card says and offers (`Deploy.diagnosis`). */
export interface DiagnosisView {
  kind: 'same-content' | 'diverged' | 'unknown';
  /** Which case it is, in plain words. */
  headline: string;
  /** Same content: exactly what Realign runs (the push from the laptop, then the command on the host). */
  commands: string[];
  /** A divergence: the commits only the host has, one per line. */
  commits: string[];
  /** Realign, when it is offered: the button, and the one question its press asks. Null for the other cases and when refused. */
  realign: { to: string; label: string; question: string } | null;
  /** Why Realign is refused, when it is. */
  refused: string | null;
}

/** The card's view of a failed deploy's diagnosis, or null when it has none. `where` is the laptop's checkout. */
export function diagnosisViewOf(d: Deploy, where: string): DiagnosisView | null {
  const diagnosis = d.diagnosis ?? null;
  if (diagnosis === null || d.state !== 'failed') return null;
  const headline = diagnosisLine(diagnosis, where);
  switch (diagnosis.case) {
    case 'same-content': {
      const to = shortSha(diagnosis.match);
      const p = diagnosis.plan;
      return {
        kind: 'same-content',
        headline,
        commands: diagnosis.refused === null ? realignLines(p) : [],
        commits: [],
        realign:
          diagnosis.refused === null
            ? {
                to: diagnosis.match,
                label: `Realign ${diagnosis.host} to ${to}`,
                question: `Move ${p.branch} on ${diagnosis.host} from ${shortSha(p.live)} to ${to}? It has the same file tree, so no file changes, and the old commit stays in ${diagnosis.host}'s reflog. Nothing is forced.`,
              }
            : null,
        refused: diagnosis.refused,
      };
    }
    case 'diverged':
      return {
        kind: 'diverged',
        headline,
        commands: [],
        commits: diagnosis.hostOnly.map((c) => `${shortSha(c.sha)} ${c.subject}`.trim()).concat(diagnosis.more ? ['…and more (see the log)'] : []),
        realign: null,
        refused: null,
      };
    case 'unknown':
      return { kind: 'unknown', headline, commands: [], commits: [], realign: null, refused: null };
  }
}

/** The job screen's Deploy section, in one line, or null when the job has no deploy. */
export function deployStatus(job: Job): string | null {
  const d = job.deploy ?? null;
  if (d === null) return null;
  const at = d.sha === null ? 'the merge' : shortSha(d.sha);
  if (d.state === 'running' && d.realigning === true) {
    const diagnosis = d.diagnosis ?? null;
    return diagnosis?.case === 'same-content' ? `Realigning ${diagnosis.host} to ${shortSha(diagnosis.match)}, then deploying ${at} of ${d.repo} again…` : 'Realigning the host…';
  }
  switch (d.state) {
    case 'none':
      return d.byRelease === true
        ? 'Merged. Ships in the next release: this app is installed, so it updates from releases, not from a restart.'
        : `No deploy recipe for ${d.repo}: nothing deployed.`;
    case 'asking':
      return `${deployQuestion(d)} Waiting on you.${d.warning ? ` Heads up: ${d.warning}` : ''}`;
    case 'running':
      if (d.waitingFor === 0) return `Restarting ARIADNE with ${at}…`;
      if (d.waitingFor !== null) {
        return `Waiting for ${d.waitingFor} running step${d.waitingFor === 1 ? '' : 's'} to finish before restarting. No queued job starts meanwhile.`;
      }
      return d.restart ? `Getting ready to restart ARIADNE with ${at}…` : `Deploying ${at} of ${d.repo}…`;
    case 'done':
      if (d.alreadyRunning === true) return `ARIADNE already runs ${at}: no restart needed.`;
      return d.restart ? `Restarted ARIADNE with ${at}.` : `Deployed ${at} of ${d.repo}.`;
    case 'failed':
      return deployFailedLine(d);
    case 'not-now':
      return `Not deployed yet: you chose Not now. Deploy now runs ${at} when you're ready.`;
  }
}

export function repoName(repoPath: string): string {
  return repoPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? repoPath;
}

export const STEP_NAMES: Record<StepName, string> = {
  understand: 'Understand',
  plan: 'Plan',
  build: 'Build',
  review: 'Independent review',
  fix: 'Fix',
  recheck: 'Review again',
  'open-pr': 'Open the PR',
  'check-pr': 'Check the PR',
  update: 'Bring up to date',
  'leave-update': 'Leave it as it was',
  'plan-phase': 'Plan the phase',
};

/**
 * What a card's coloured edge says: failed (stopped), waiting on Nick, running, done (finished, not ended early), or
 * idle (queued, ended early, or sitting at an open PR).
 */
export type CardState = 'failed' | 'waiting' | 'running' | 'done' | 'handed-off' | 'idle';

/**
 * A card on the board: at most four lines. The title; the repo, what is happening now and for how long; the model it
 * runs on; and what it waits on Nick for, if anything. Never the whole request: that is on the job screen.
 */
export interface CardView {
  id: string;
  /** The short title, under 60 characters (`displayTitle`), with a project job's item id in front (`itemTitle`). */
  title: string;
  /** The repo by its name; an investigation has none yet. */
  repo: string;
  /** What is happening now, in a few words. */
  now: string;
  inStageMs: number;
  /** The first thing it waits on Nick for, with how many more; null when it waits on nothing. */
  wait: string | null;
  state: CardState;
  /** A done card whose PR the app's record says is still open: Clear asks first. */
  prOpen: boolean;
  /** The files a PR card conflicts on with its trunk, by the last read, or null when it doesn't conflict. */
  conflicts: string[] | null;
  /** The card carries the Merge control: the job is at its open PR with nothing on it (`mergeViewOf`). */
  merge: boolean;
  /** The model and effort the job runs on (`modelTagOf`): a fourth line. Null where the host gave no tags, or nothing applies. */
  model: ModelTag | null;
  /** The risk tier ARIADNE decided from the changed files (`riskBadge`), with why in `title`; null before the first build. */
  risk?: { tier: RiskTier; text: string; title: string } | null;
  /** Only on a Partial job awaiting Nick's decision: the red line ("Partial: 2 of 5 Done-when items are not met"), the items in `title`. */
  partial?: { line: string; title: string };
}

export interface BoardView {
  columns: { stage: Stage; label: string; cards: CardView[] }[];
  /** Waiting on you, oldest first: each job's waits, then its at-work panels, so a block stays where it was clicked. */
  waiting: { job: Job; items: StripItem[] }[];
  running: number;
  /** Only the jobs that wait on Nick (`waitsOnYou`); at-work panels don't count. */
  waitingOnYou: number;
  /** Jobs cleared from the board, most recently cleared first: the way back to their job screens. */
  cleared: ClearedView[];
}

export interface ClearedView {
  id: string;
  key: string;
  title: string;
  /** When it was cleared, and whether by the 7-day rule. */
  at: string;
  auto: boolean;
}

/**
 * `dismissed`: jobs whose "PR opened" panel Nick has dismissed. `runs`: the live jobs' step runs (the banner's), for
 * how long each step a held restart waits on has run. `tags`: each job's model tag (`modelTagsOf`); none, none drawn.
 */
export function boardOf(
  jobs: Job[],
  now: number,
  dismissed: ReadonlySet<string> = new Set(),
  runs: StepRun[] = [],
  tags: Record<string, ModelTag> = {},
): BoardView {
  // A cleared job is off the board and off Waiting on you; its record and job screen stay.
  const byAge = jobs.filter((j) => j.cleared === null).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const waiting = byAge.flatMap((job) => {
    const items: StripItem[] = [...waitItems(job), ...atWorkItems(job, now, dismissed, { jobs, runs })];
    return items.length > 0 ? [{ job, items }] : [];
  });
  return {
    columns: COLUMNS.map((c) => ({ ...c, cards: byAge.filter((j) => j.stage === c.stage).map((j) => cardOf(j, now, tags[j.id] ?? null)) })),
    waiting,
    running: jobs.filter((j) => j.running).length,
    waitingOnYou: byAge.filter(waitsOnYou).length,
    cleared: jobs
      .flatMap((j) => (j.cleared === null ? [] : [{ id: j.id, key: j.ticketKey ?? repoName(j.repoPath), title: itemTitle(j), at: j.cleared.at, auto: j.cleared.auto }]))
      .sort((a, b) => b.at.localeCompare(a.at)),
  };
}

/**
 * The files the card lists under a PR that conflicts. A job across repos names each file by its repo ("beta: src/a.ts"), so a conflict in B
 * shows on B and never as the job's own (D41, MR7); a single-repo job gives 's files, as it always did.
 */
function conflictFilesOf(job: Job): string[] | null {
  const repos = repoConflictsOf(job, repoName(job.repoPath));
  if (repos === null) return conflictOf(job)?.files ?? null;
  if (repos.length === 0) return null;
  return repos.flatMap((c) => (c.files.length > 0 ? c.files.map((f) => `${c.repo}: ${f}`) : [`${c.repo}: conflicts with ${c.trunk}`]));
}

function cardOf(job: Job, now: number, model: ModelTag | null): CardView {
  const waits = waitItems(job);
  const first = waits[0];
  return {
    id: job.id,
    title: itemTitle(job),
    repo: [repoLine(job), ...(job.project ? [`${job.project.project} · ${job.project.plannedId}`] : [])].join(' · '),
    now: nowLine(job),
    inStageMs: Math.max(0, now - Date.parse(job.stageSince)),
    wait: first ? waitLabel(first) + (waits.length > 1 ? ` (+${waits.length - 1} more)` : '') : null,
    state: cardState(job),
    prOpen: prStillOpen(job),
    conflicts: job.step === null ? conflictFilesOf(job) : null,
    merge: mergeViewOf(job) !== null,
    model,
    ...(riskBadge(job) !== null ? { risk: riskBadge(job) } : {}),
    ...(partialHeld(job) && partialOf(job) !== null ? { partial: { line: partialLine(partialOf(job)!), title: unmetOf(partialOf(job)!).join('\n') } } : {}),
  };
}

/**
 * The model a job runs on, as its card (and its project row) shows it: "build · Sonnet, high". Live while a step runs,
 * muted otherwise, "next · understand · Sonnet, medium" before any run.
 */
export interface ModelTag {
  /** The line: `<step> · <Model>, <effort>`, with "next · " first for a step not run yet. */
  text: string;
  /** `live`: a step runs on it now; `muted`: the last step's, or the next step's. */
  tone: 'live' | 'muted';
  /** Nothing has run yet: this is what the next step will run on. */
  next: boolean;
  /** A Hard job: build and fix run on Opus, high. */
  hard: boolean;
  /** A lean job (D58): present, and true, only on one that is. */
  lean?: boolean;
  /** Set when claude ran a model other than the one ARIADNE passed: what was asked and what ran. Else null. */
  title: string | null;
}

/** An alias capitalised ("Sonnet", "Opus", "Fable"); any other model name as it is. */
export function modelName(model: string): string {
  return MODEL_SUGGESTIONS.includes(model as (typeof MODEL_SUGGESTIONS)[number]) ? model.charAt(0).toUpperCase() + model.slice(1) : model;
}

/** Whether what claude reported is the model ARIADNE passed: equal, or the passed alias is in its name (case ignored). */
function sameModel(passed: string, used: string): boolean {
  const p = passed.toLowerCase();
  const u = used.toLowerCase();
  return u === p || u.includes(p);
}

/**
 * The job's model tag, or null. `run` is the job's latest step run that has a model (the store's `latestModelRuns`; app
 * steps such as open-pr record none, so they never replace it), or null with none. `settings` are Options' (the defaults
 * when models.json doesn't read). Never throws.
 */
export function modelTagOf(job: Job, run: StepRun | null, settings: ModelSettings): ModelTag | null {
  const hard = job.hard === true;
  const tag = (step: string, m: { model: string; effort: string | null }, tone: ModelTag['tone'], used: string | null, next = false): ModelTag => {
    const differs = used !== null && used !== '' && !sameModel(m.model, used);
    const shown = differs ? used : modelName(m.model);
    const line = `${step} · ${m.effort === null ? shown : `${shown}, ${m.effort}`}`;
    return {
      text: next ? `next · ${line}` : line,
      tone,
      next,
      hard,
      ...(leanOf(job) ? { lean: true } : {}),
      title: differs ? `ARIADNE asked for ${modelLine(m) ?? m.model}; claude ran ${used}` : null,
    };
  };
  // A lean job has no understand run (the app writes its brief), so what it runs next is build.
  if (leanOf(job) && run === null && (job.step === 'understand' || (job.stage === 'queued' && job.step === null))) {
    return tag('build', modelFor('build', job, settings), 'muted', null, true);
  }
  if (job.running && isModelStep(job.step)) {
    // The step's own unfinished run, or, in the gap before it is saved, what the app is passing it.
    if (run !== null && run.endedAt === null && run.step === job.step && run.model !== null) return tag(run.step, { model: run.model, effort: run.effort }, 'live', run.modelUsed);
    return tag(job.step, modelFor(job.step, job, settings), 'live', null);
  }
  if (run !== null && run.model !== null) return tag(run.step, { model: run.model, effort: run.effort }, 'muted', run.modelUsed);
  if (job.closed !== null || job.cleared !== null) return null;
  // "next" only for a job that has not started (queued) or that sits on a Claude step. A job past its steps (Done, at its
  // PR, between steps) with only pre-D23 runs has no model to show and no step it will run next.
  if (job.stage !== 'queued' && !isModelStep(job.step)) return null;
  const step: ModelStep = isModelStep(job.step) ? job.step : job.kind === 'plan-phase' ? 'plan-phase' : 'understand';
  return tag(step, modelFor(step, job, settings), 'muted', null, true);
}

/** Every job's tag, by job id: `runs` are the latest model runs (any order, one per job is enough). Jobs with none are left out. */
export function modelTagsOf(jobs: Job[], runs: StepRun[], settings: ModelSettings): Record<string, ModelTag> {
  const latest = new Map<string, StepRun>();
  for (const r of runs) {
    if (r.model === null) continue;
    const have = latest.get(r.jobId);
    if (have === undefined || r.id > have.id) latest.set(r.jobId, r);
  }
  const tags: Record<string, ModelTag> = {};
  for (const j of jobs) {
    const t = modelTagOf(j, latest.get(j.id) ?? null, settings);
    if (t !== null) tags[j.id] = t;
  }
  return tags;
}

/** The card's repo, or what stands for it on a job with none. */
function repoLine(job: Job): string {
  if (job.kind === 'plan-phase') return `plans ${job.planning?.project ?? 'a project'}`;
  if (job.kind === 'triage') return 'triage';
  if (job.kind === 'investigate' && !job.repoPath) return 'repo not known yet';
  return repoName(job.repoPath);
}

/** The card's state, for its edge. What waits on Nick comes only from waitsOnYou, so a running job paused on an approval is waiting. */
export function cardState(job: Job): CardState {
  if (job.stopped) return 'failed';
  if (waitsOnYou(job)) return 'waiting';
  if (job.running) return 'running';
  // Handed off is its own state: not done (merged), and not ended (cancelled).
  if (isHandedOff(job)) return 'handed-off';
  if (job.stage === 'done' && !job.closed) return 'done';
  return 'idle';
}

const OUTCOME_NAMES = { change: 'small change', answer: 'answer', handoff: 'hand off' } as const;

/**
 * The plan card's lines: understand's triage ("Outcome: small change. <why>") and the plan's file count against the
 * limits ("Plan touches 3 files (limit 5) · 120 lines estimated (limit 200)"). Each only once it is known.
 */
export function planCardLines(job: Job): string[] {
  const lines: string[] = [];
  const triage = job.triage ?? null;
  if (triage !== null) lines.push(`Outcome: ${OUTCOME_NAMES[triage.outcome]}.${triage.why ? ` ${triage.why}` : ''}`);
  const size = job.planSize ?? null;
  // A multi-repo job: the whole job against its limits, then each repo against its own.
  if (size !== null && size.job) {
    lines.push(`Plan touches ${measureLine(size.measure, size.limits)} (${WHOLE_JOB})`);
    for (const p of size.job.parts) lines.push(`  ${p.repo}: ${measureLine(p.measure, p.limits)}`);
  }
  else if (size !== null) lines.push(`Plan touches ${measureLine(size.measure, size.limits)}`);
  // The tier the plan expects, one line. Only what the plan said: the changed files decide it after the build.
  const expected = proposedLine(job);
  if (expected !== null) lines.push(expected);
  return lines;
}

/**
 * The job screen's one line on the risk tier, with why: the decided tier (and the file that made it normal), or the tier the
 * plan expects before one is decided. Null for a job with neither (an investigation, a plan-phase job, one saved before it).
 */
export function riskViewOf(job: Job): { tier: RiskTier | null; line: string } | null {
  const line = riskLine(job);
  return line === null ? null : { tier: job.risk?.decided?.tier ?? null, line };
}

/** How a job that ended as an Answer, a Hand off or a triage verdict says so, in a line for the job screen; null for any other. */
export function outcomeLine(job: Job): string | null {
  const o = job.outcome ?? null;
  if (o === null) return null;
  if (o.kind === 'answer') {
    const open = (job.questions ?? []).filter((q) => q.answer === null).length;
    return o.approvedAt !== undefined ? `Answered and approved: ${o.summary}` : open > 0 ? `Answered: ${o.summary} (${open} ${open === 1 ? 'question is' : 'questions are'} still open)` : `Answered: ${o.summary}`;
  }
  if (o.kind === 'verdict') return verdictLine(o.verdict);
  const where = o.branch ? ` The work is on ${o.branch.name}${o.branch.sha ? ` at ${o.branch.sha.slice(0, 7)}` : ''}.` : '';
  return `Handed off to proper dev: ${o.summary}.${where}`;
}

/** "14 Dec 15:02": a short stamp in the engineer's local time. */
export function shortStamp(iso: string): string {
  const d = new Date(iso);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${d.getDate()} ${months[d.getMonth()]} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** Each time "too big" was carried on past, for the job screen: "Carried on past 9 files (limit 5): you, 14 Dec 15:02". */
export function overrideLines(job: Job): string[] {
  return (job.sizeOverrides ?? []).map((o) => `Carried on past ${sizeWhyLine(o.breaches, o.after === 'plan', o.reason)}: ${o.by}, ${shortStamp(o.at)}`);
}

/** The one "too big for ARIADNE?" card, at understand, plan and build or fix: why, and what is already done. */
export interface SizeCard {
  heading: string;
  /** One line per breach ("18 files (limit 5)"), or the agent's own reason. */
  why: string[];
  /** How the why was measured, in a line (the real diff, the file list, or the agent's word). */
  basis: string;
  /** What is already done, so a hand-off loses nothing. */
  done: string[];
}

export const SIZE_CARD_HEADING = 'Too big for ARIADNE?';

export function sizeCardOf(job: Job, wait: SizeLimitWait): SizeCard {
  const estimated = wait.estimated === true;
  const why =
    wait.breaches.length > 0
      ? wait.breaches.map((b) => breachLine(b, estimated))
      : wait.reason
        ? [`The agent judged it too big: ${wait.reason.limit}`, ...(wait.reason.summary && wait.reason.summary !== wait.reason.limit ? [wait.reason.summary] : [])]
        : ['It is past a size limit'];
  const basis =
    wait.after === 'understand'
      ? "From the agent's own reading of the request, not from a measure. Its notes are in handoff.md."
      : estimated
        ? "Measured from the file list, not from what the agent said. Lock and generated files aren't counted."
        : "Measured from the real diff against the base commit, not from what the agent said. Lock and generated files aren't counted.";
  const done: string[] = [];
  done.push(
    wait.after === 'understand'
      ? job.kind === 'investigate'
        ? 'The investigation ran: its notes are in handoff.md'
        : 'Understand ran: its notes are in handoff.md'
      : 'Understand ran: brief.md and done-when.md are written',
  );
  if (wait.after !== 'understand' && (job.visibleChange === true || extrasOf(job).length > 0)) done.push('The plan is written (plan.md)');
  if (wait.after === 'build' || wait.after === 'fix') done.push(`The work is on work-loop/${job.id}`);
  // A multi-repo job: each repo's tests apart, so a repo with no test command says "not run" for itself only.
  if (wait.after === 'build' || wait.after === 'fix') done.push(...repoTestsCardLines(job.repoTests ?? []));
  return { heading: SIZE_CARD_HEADING, why, basis, done };
}

/** What is happening now, in a few words: a card's middle line, and a banner chip's tooltip. */
export function nowLine(job: Job): string {
  if (job.stage === 'done') {
    if (job.closed) return 'Ended';
    if (isAnswered(job) && job.outcome) return `${isApprovedAnswer(job) ? 'Answered and approved' : 'Answered'}: ${job.outcome.summary}`;
    if (isHandedOff(job) && job.outcome) return `Handed off: ${job.outcome.summary}`;
    if (job.outcome?.kind === 'verdict') return verdictLine(job.outcome.verdict);
    if (job.deploy?.state === 'running') {
      if (job.deploy.waitingFor === 0) return 'Done: restarting';
      return job.deploy.waitingFor !== null ? 'Done: waiting to restart' : 'Done: deploying';
    }
    if (job.deploy?.state === 'failed') return 'Done: deploy failed';
    if (job.deploy?.state === 'done' && job.deploy.alreadyRunning === true) return 'Done: already running';
    return job.deploy?.state === 'done' ? (job.deploy.restart ? 'Done: restarted' : 'Done: deployed') : 'Done';
  }
  if (job.stage === 'queued' && job.waiting?.kind === 'create-remote') {
    return job.waiting.state === 'creating' ? 'New repo: making the remote' : 'New repo: waiting on you to make the remote';
  }
  if (job.stage === 'queued' && job.waiting?.kind === 'question') return 'Asks you first';
  if (job.stage === 'queued') return 'Waiting for a free slot';
  if (job.waiting?.kind === 'approve-phase' && job.waiting.state === 'adding') return 'Adding the phase to the project';
  if (job.stage === 'pr' && job.step === null) {
    if ((job.merging ?? null) !== null) return 'Merging the PR…';
    const conflict = conflictOf(job);
    if (conflict) return `Conflicts with ${conflict.trunk}`;
    if ((job.mergeWhenReady ?? null) !== null) return 'Merges when checks pass';
    return job.prUrl ? 'PR open' : 'At the PR';
  }
  if (job.waiting?.kind === 'finding-questions') return `Questions for you: ${answeredLine(job.questions ?? [])}`;
  if (job.step === null) return '';
  if (openingPr(job)) return 'Opening the PR…';
  const step = STEP_NAMES[job.step];
  if (job.running) return job.approvals.length > 0 ? `${step}: paused on an approval` : `${step}: running`;
  if (job.stopped) return `${step}: stopped`;
  return `${step}: waiting on you`;
}

/** What the job screen offers beside the PR link. */
export interface PrView {
  /** The PR conflicts with its trunk, with no step on the job: "Conflicts with <trunk>" and the files. */
  conflict: { trunk: string; files: string[] } | null;
  /** "It is merged": never while the PR conflicts, or while a step is on the job. */
  merged: boolean;
  /** "Bring up to date": on a conflicting PR with no step on the job. */
  bringUpToDate: boolean;
  /** "Leave it as it was": a Bring up to date that asked or stopped can be undone, with nothing pushed. */
  leaveUpdate: boolean;
  /** The Merge control, at an open PR with nothing on it; null otherwise. */
  merge: MergeView | null;
}

export function prViewOf(job: Job): PrView {
  const atOpen = job.stage === 'pr' && job.prUrl !== null && job.step === null && !job.running;
  const conflict = atOpen ? conflictOf(job) : null;
  return {
    conflict,
    merged: atOpen && conflict === null,
    bringUpToDate: conflict !== null,
    leaveUpdate: job.step === 'update' && !job.running && (job.waiting?.kind === 'question' || job.stopped !== null),
    merge: mergeViewOf(job),
  };
}

/**
 * What the Merge control shows (the PR opened panel, the PR card, the job screen's PR line):
 * - merge: a GitHub PR. `block` null enables Merge, else it is why not, in words, beside the greyed button;
 *   `offerWhenPass` while only running checks hold it back; `armed` once Nick chose Merge when checks pass, with
 *   `armedLine`; `merging` while the app merges; `conflict` to put Bring up to date beside it; `error` gh's last refusal.
 * - open-in: any other PR (Azure DevOps, TFS) is merged on its own page, never from ARIADNE. On an on-premises TFS
 *   (`tfs`) the link is the PR's own page, or, when the app couldn't make the PR (`draft` set, with its `why`), TFS's
 *   create-PR page for the pushed branch, and `draft` is the title and description to paste.
 *   `conflict` puts Bring up to date beside it, as on a GitHub PR.
 */
export type MergeView =
  | {
      kind: 'merge';
      block: string | null;
      offerWhenPass: boolean;
      armed: boolean;
      armedLine: string | null;
      merging: boolean;
      conflict: boolean;
      error: string | null;
      /** A job across repos: the button is Merge all (the runner checks every PR first and says why not), never a single Merge. */
      multi?: true;
    }
  | { kind: 'open-in'; label: string; url: string; tfs?: true; draft?: PrDraft | null; conflict?: true };

/**
 * What stands before a PR link: "PR:", or "Make the PR:" for a link to an on-premises TFS's create-PR page (the app
 * pushed the branch; the PR is made there).
 */
export function prLinkLabel(prUrl: string | null): string {
  return isTfsCreatePrLink(prUrl) ? 'Make the PR:' : 'PR:';
}

/** The line over a TFS create-PR link on the PR opened panel. */
export const TFS_PUSHED_LINE = 'The branch is pushed to TFS. Make the PR there:';

export function mergeViewOf(job: Job): MergeView | null {
  if (!atOpenPr(job) || job.prUrl === null) return null;
  if (extrasOf(job).length > 0) {
    // Merge all (D41, MR8): one control for the whole job. The preflight is the runner's, made on a fresh read when it is pressed.
    const chain = job.chain ?? null;
    const armed = chain?.armed === true;
    const merging = (job.merging ?? null) !== null || extrasOf(job).some((x) => (x.pr?.merging ?? null) !== null);
    return { kind: 'merge', multi: true, block: null, offerWhenPass: !armed, armed, armedLine: armed ? 'Merges each PR in order as its checks pass' : null, merging, conflict: false, error: job.mergeError ?? null };
  }
  if (!isGitHubPr(job.prUrl)) {
    const where = /dev\.azure\.com|\.visualstudio\.com/i.test(job.prUrl) ? 'Azure DevOps' : 'TFS';
    // A conflict (read with git alone on TFS) puts Bring up to date beside it, as on a GitHub PR.
    const open = { kind: 'open-in' as const, label: `Open the PR in ${where}`, url: job.prUrl, ...(conflictOf(job) !== null ? { conflict: true as const } : {}) };
    return isOnPremTfs(job.prUrl) ? { ...open, tfs: true, draft: job.prDraft ?? null } : open;
  }
  const armed = (job.mergeWhenReady ?? null) !== null;
  const checks = job.prMerge?.checks ?? null;
  return {
    kind: 'merge',
    block: mergeBlock(job),
    offerWhenPass: !armed && checksPending(job),
    armed,
    armedLine: armed ? `Merges when checks pass${checks && checks.total > 0 ? ` (${checks.total - checks.pending.length} of ${checks.total})` : ''}` : null,
    merging: (job.merging ?? null) !== null,
    conflict: conflictOf(job) !== null,
    error: job.mergeError ?? null,
  };
}

export type StepState = 'done' | 'running' | 'waiting' | 'stopped' | 'later';

export interface StepView {
  step: StepName;
  name: string;
  session: string;
  state: StepState;
  runs: number;
  ms: number;
  /** The cost claude reported for the step's runs, each run's own share (`ownCostsOf`), summed; runs with none left out. */
  costUsd: number;
  /** The model and effort of the step's latest run, and the model claude said it ran on; null with none recorded. */
  model: string | null;
  effort: string | null;
  modelUsed: string | null;
}

const SESSION: Record<StepName, string> = {
  understand: 'Session A',
  plan: 'Session A',
  build: 'Session B, new',
  fix: 'fresh session',
  review: 'fresh session',
  recheck: 'fresh session',
  'open-pr': 'the app',
  'check-pr': 'the app',
  update: 'fresh session',
  'leave-update': 'the app',
  'plan-phase': 'Session A',
};

// A run's own cost (claude's `total_cost_usd` on a resumed session is a running total) is src/core/cost.ts's rule,
// re-exported so this file's callers are unchanged.
export { ownCostsOf };

/** The job's steps in order, with each one's state, time and cost so far. Optional steps show once reached. */
export function stepsOf(job: Job, runs: StepRun[]): StepView[] {
  // A planning job has one step; its gate is that step's wait.
  const order: StepName[] =
    job.kind === 'plan-phase' ? ['plan-phase'] : job.kind === 'triage' ? ['understand'] : ['understand', 'plan', 'build', 'review', 'fix', 'recheck', 'open-pr', 'update'];
  const reached = (s: StepName): boolean => job.step === s || runs.some((r) => r.step === s);
  const own = ownCostsOf(runs);
  return order
    .filter((s) => {
      if (s === 'plan') return job.visibleChange !== false || extrasOf(job).length > 0;
      if (s === 'fix' || s === 'recheck' || s === 'update') return reached(s);
      return true;
    })
    .map((s) => {
      const mine = runs.filter((r) => r.step === s);
      const latest = mine.at(-1) ?? null;
      return {
        step: s,
        name: STEP_NAMES[s],
        session: SESSION[s],
        state: stateOf(job, s, mine),
        runs: mine.length,
        ms: mine.reduce((sum, r) => sum + runMs(r), 0),
        costUsd: mine.reduce((sum, r) => sum + (own.get(r.id) ?? 0), 0),
        model: latest?.model ?? null,
        effort: latest?.effort ?? null,
        modelUsed: latest?.modelUsed ?? null,
      };
    });
}

/**
 * A step row's line on the job screen: "12 min · 2 runs · sonnet, high · $1.23", the time and runs, the latest run's
 * model and effort, and the cost the runs reported. Empty for a step with no runs.
 */
export function stepRunLine(s: StepView): string {
  if (s.runs === 0) return '';
  const model = modelLine(s);
  return [formatDuration(s.ms), `${s.runs} run${s.runs > 1 ? 's' : ''}`, ...(model ? [model] : []), `$${s.costUsd.toFixed(2)}`].join(' · ');
}

/**
 * The job screen's one line on the lean lane (D58): what a lean job skipped, or why a job marked lean is not. Null for a job
 * not marked lean.
 */
export function leanViewOf(job: Job): { on: boolean; line: string } | null {
  if (job.lean !== true) return null;
  const why = leanWhyNot(job);
  if (why !== null) return { on: false, line: `Not lean: ${why}` };
  return { on: true, line: 'Lean: no understand, plan or recheck; the review runs on its own row (Options)' };
}

/** The job screen's Hard switch: on or off, and why it can't change now (null when it can). Null for a job with no build. */
export function hardViewOf(job: Job): { on: boolean; why: string | null } | null {
  if (isPlainKind(job)) return null;
  const on = job.hard ?? false;
  if (job.stage === 'done') return { on, why: 'the job has ended' };
  if (job.running) return { on, why: 'set it once this step ends' };
  return { on, why: null };
}

function stateOf(job: Job, step: StepName, runs: StepRun[]): StepState {
  // Waiting to open the PR, or on an earlier PR attempt, is the PR step's wait, whichever step came before it.
  const atPr = job.kind !== 'plan-phase' && (job.step === 'check-pr' || job.waiting?.kind === 'open-pr' || job.waiting?.kind === 'pr-found');
  const current = step === 'open-pr' ? atPr || job.step === 'open-pr' : job.step === step && !atPr;
  if (current && job.running) return 'running';
  if (current && job.stopped) return 'stopped';
  if (current && job.waiting) return 'waiting';
  if (step === 'open-pr') return job.prUrl ? 'done' : 'later';
  return runs.some((r) => r.outcome === 'finished') ? 'done' : 'later';
}

/** How long a run took: its result's own time, or from start to end. 0 while it runs. */
export function runMs(r: StepRun): number {
  if (r.durationMs !== null) return r.durationMs;
  if (r.endedAt === null) return 0;
  return Math.max(0, Date.parse(r.endedAt) - Date.parse(r.startedAt));
}

/** "40 s", "6 min", "1 h 05". */
export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}`;
}

/**
 * The known repo an investigation's `Repo:` line names: by its name, or the name in a clone URL (`.../_git/<name>`,
 * `.../<name>.git`), case ignored. Null if none, or more than one.
 */
export function matchRepo(found: string, repos: KnownRepo[]): KnownRepo | null {
  const name = (found.trim().replace(/[\\/]+$/, '').split(/[\\/:]/).pop() ?? '').replace(/\.git$/i, '').toLowerCase();
  const folder = (p: string): string => (p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '').toLowerCase();
  const hits = repos.filter((r) => r.name.toLowerCase() === name || folder(r.path) === name);
  return hits.length === 1 ? (hits[0] ?? null) : null;
}

/** A clone URL the app can clone: https or ssh. */
export function isCloneUrl(text: string): boolean {
  return /^(https:\/\/|git@|ssh:\/\/)\S+$/.test(text.trim());
}

/** What the repo dropdown sends for "Not sure: investigate first". */
export const INVESTIGATE = 'investigate';

/** What the repo dropdown sends for "Triage this ticket". */
export const TRIAGE = 'triage';

/** A draft the job screen shows for a person to copy and send: ARIADNE sends nothing. */
export interface TriageDraft {
  heading: string;
  text: string;
  /** Who a drafted question is for; null for a reply. */
  who: string | null;
  note: string;
}

/** One of the Tier 3 screen's seven fields as drafted: its text, or a gap for a person to fill. */
export interface EscalationRow {
  label: string;
  /** The Jira field it belongs to, shown so a person pastes it in the right place. */
  fieldId: string;
  /** The drafted text; null for a gap. */
  text: string | null;
  gap: boolean;
  note: string;
}

/** One of SOP-007's four conditions: `drafted` when the draft covers it, `confirm` when only a person can say it is met. */
export interface EscalationCondition {
  text: string;
  state: 'drafted' | 'confirm';
}

/** The escalation draft of an escalate verdict. ARIADNE only drafts: it never moves the ticket, changes its tier or writes a field. */
export interface EscalationView {
  rows: EscalationRow[];
  conditions: EscalationCondition[];
  line: string;
}

export const ESCALATION_LINE =
  'ARIADNE only drafts: moving the ticket or changing its tier is yours, after a Tier 2 colleague has agreed.';
export const COLLEAGUE_CONDITION = 'A Tier 2 colleague has agreed';

/** The job screen's verdict panel, as rows: pure, so the window only draws it. */
export interface TriageView {
  verdict: Verdict;
  /** "Code fix · high confidence". */
  heading: string;
  confidence: Confidence;
  summary: string;
  /** "Settled by: duplicate", or that no cheap check did. */
  settledBy: string;
  evidence: string[];
  nextStep: string;
  steps: string[] | null;
  check: string | null;
  drafts: TriageDraft[];
  /** "Carried on as job-… in <repo>" once a code fix started its ticket job; else null. */
  carriedOn: string | null;
  /** An escalate verdict's Tier 3 draft; null for every other verdict. */
  escalation: EscalationView | null;
}

/** SOP-007's four conditions. Only the colleague's agreement is never drafted: no step can know it, so it is always for a person to confirm. */
function escalationOf(v: EscalationDraft): EscalationView {
  const rows: EscalationRow[] = ESCALATION_FIELDS.map((f) => {
    const text = v[f.key];
    return { label: f.label, fieldId: f.fieldId, text, gap: text === null, note: DRAFT_NOTE };
  });
  const filled = (key: EscalationKey): boolean => v[key] !== null;
  const state = (ok: boolean): 'drafted' | 'confirm' => (ok ? 'drafted' : 'confirm');
  return {
    rows,
    conditions: [
      { text: 'Full diagnosis', state: state(filled('agentSummary') && filled('developmentDetails')) },
      { text: 'Reproduction steps', state: state(filled('developmentDetails')) },
      { text: COLLEAGUE_CONDITION, state: 'confirm' },
      { text: 'Resolution attempted at Tier 2 and hit a limit', state: state(filled('troubleshooting')) },
    ],
    line: ESCALATION_LINE,
  };
}

/** A triage's verdict as the panel draws it; null for any job that did not end with one. */
export function triageViewOf(job: Job): TriageView | null {
  if (!isTriaged(job) || job.outcome?.kind !== 'verdict') return null;
  const v = job.outcome.verdict;
  const drafts: TriageDraft[] = [];
  if (v.question !== undefined) drafts.push({ heading: 'Question', text: v.question, who: v.askWho ?? null, note: DRAFT_NOTE });
  if (v.draftReply !== undefined) drafts.push({ heading: 'Draft reply', text: v.draftReply, who: null, note: DRAFT_NOTE });
  return {
    verdict: v.verdict,
    heading: `${VERDICT_LABEL[v.verdict].replace(/^./, (c) => c.toUpperCase())} · ${v.confidence} confidence`,
    confidence: v.confidence,
    summary: v.summary,
    settledBy: v.cheapCheck === 'none' ? 'No cheap check settled it' : `Settled by: ${CHEAP_CHECK_LABEL[v.cheapCheck]}`,
    evidence: v.evidence,
    nextStep: v.nextStep,
    steps: v.steps ?? null,
    check: v.check ?? null,
    drafts,
    carriedOn: job.handedOn ? `Carried on as ${job.handedOn.jobId} in ${job.handedOn.repoName}` : null,
    escalation: v.verdict === 'escalate' ? escalationOf(v.escalation ?? emptyEscalation()) : null,
  };
}
