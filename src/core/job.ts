// The job model. A job is one card: one request, one worktree, several short sessions.
// Everything here is plain data, so a job round-trips through JSON (and SQLite) unchanged.

import type { LimitKey, Limits } from './budget.js';
import { type Delivery, partialHeld } from './delivery.js';
import type { LiveDiagnosis, RealignRecord } from './deploy.js';
import type { ModelStep } from './models.js';
import type { ExtraRepo, MergeChain } from './multirepo.js';
import type { FindingQuestion } from './questions.js';
import type { RiskRecord } from './risk.js';
import type { SignInHold } from './signin.js';
import type { RepoTests } from './repotests.js';
import type { Breach, JobLimits, JobMeasure, LimitKind, SizeMeasure } from './size.js';
import type { TriageVerdict, Verdict as VerdictWord } from './triage.js';

/** The board's columns. */
export type Stage = 'queued' | 'understanding' | 'plan' | 'building' | 'review' | 'pr' | 'done';

/**
 * The steps a job runs. Each Claude step is its own short session; `open-pr` is done by the app itself.
 * - author session (A): understand, plan
 * - builder session (B): build
 * - a fresh session each time: review, recheck, and fix (briefed with the findings, plan, done-when and diff, never
 *   resuming the build's session)
 */
// open-pr and check-pr are done by the app itself. check-pr is read-only: it runs before retrying a PR step
// that stopped, so nothing is pushed or opened twice. update (Bring up to date) is a fresh Claude session started at
// the PR, run in Building: the app starts merging the trunk into the job's branch, the step settles the conflicts,
// tests and commits, and the app pushes the job's branch, back at the PR. leave-update is the app's own, at the PR:
// Leave it as it was, putting the branch back where it was before the update, then back to the open PR.
// plan-phase is a planning job's one step (author session): it reads a brief and writes a project phase's jobs.
export type StepName =
  | 'understand'
  | 'plan'
  | 'build'
  | 'review'
  | 'fix'
  | 'recheck'
  | 'open-pr'
  | 'check-pr'
  | 'update'
  | 'leave-update'
  | 'plan-phase';

/**
 * Whether the job's open PR can merge into its trunk, as last read from GitHub or Azure DevOps. `files` are the files
 * that conflict, worked out locally (empty when they couldn't be). `unknown`: the host is still working it out, and
 * nothing changes on screen.
 */
export interface PrMerge {
  state: 'mergeable' | 'conflicts' | 'unknown';
  files: string[];
  at: string;
  /** The PR itself, as the same read found it. Missing in a read made before Merge came (read it `?? null`). */
  pr?: PrState | null;
  /**
   * The PR's required checks (GitHub), as the same read found them; null when they couldn't be read, and missing in a
   * read made before Merge came. A PR with no required checks reads as 0 of 0: passed.
   */
  checks?: PrChecks | null;
}

/** A PR's title and description, ready to paste into a host's own create-PR page. */
export interface PrDraft {
  title: string;
  body: string;
  /** Why the app couldn't make the PR itself (on an on-premises TFS) and gives its create-PR page instead; one line, never a secret. Read `?? null`. */
  why?: string;
}

/** Whether the PR is open, a draft, closed unmerged, or merged, by the host. */
export type PrState = 'open' | 'draft' | 'closed' | 'merged';

/** A PR's required checks: how many, how many passed (or were skipped), and the names of those still running or failed. */
export interface PrChecks {
  total: number;
  passed: number;
  pending: string[];
  failed: string[];
}

/** A PR on GitHub, the only host ARIADNE merges on. Anything else (Azure DevOps, TFS) is opened in its browser page. */
export function isGitHubPr(url: string): boolean {
  return /github\.com[/:]/i.test(url);
}

/** The PR's number from its link (`/pull/<n>` on GitHub, `/pullrequest/<n>` on Azure DevOps), or null. */
export function prNumberOf(url: string): number | null {
  const m = /\/(?:pull|pullrequest)\/(\d+)(?:[/?#]|$)/i.exec(url);
  return m?.[1] ? Number(m[1]) : null;
}

/**
 * - ticket: a ticket's fix, in the repo picked; build: plain words, in the repo picked;
 * - investigate: a ticket whose repo Nick doesn't know yet. Only understand runs, with no repo and no worktree (its
 *   `repoPath` and `baseBranch` are empty). It ends with the repo it's in, "not a code job", or a question.
 * - plan-phase: "Plan a phase". Only the plan-phase step runs, with no repo and no worktree, reading a brief and
 *   writing a project phase's planned jobs into plan.md. Nick approves it at the gate, and the app adds the phase to
 *   the project's file. It changes no repo.
 * - triage: one ND or NT ticket judged to exactly one verdict (src/core/triage.ts). Like an investigation: only understand
 *   runs, with no repo and no worktree, in a plain folder. It ends with `outcome.kind === 'verdict'`, changes no code,
 *   writes nothing to Jira and sends nothing: a draft reply or question is text on the job.
 */
export type JobKind = 'ticket' | 'build' | 'investigate' | 'plan-phase' | 'triage';

/** A job with no repo and no worktree, whose step runs in a plain folder: an investigation, a triage, a planning job. */
export function isPlainKind(job: { kind: JobKind }): boolean {
  return job.kind === 'investigate' || job.kind === 'triage' || job.kind === 'plan-phase';
}

/** A planning job's project (existing, or new) and its brief (a full path to a file). */
export interface Planning {
  project: string;
  brief: string;
}

/** Something only Nick can settle. While a job has one, it waits on him. */
export type Wait =
  | { kind: 'question'; text: string }
  /**
   * An answer that needs Nick's approval: its finding.md lists questions for him (`## Questions for Nick`), kept on the job as
   * `questions`. The card asks the first open one, with the step's recommended answer; when every question has an answer the job
   * ends answered and approved. `summary` is the finding's summary line, for the outcome the job ends with.
   */
  | { kind: 'finding-questions'; summary: string }
  | { kind: 'approve-plan' }
  | { kind: 'open-pr' }
  /** `findingsText`: findings.md as it stood when the re-check ended (cut), for the card's list; missing in a wait saved before it. */
  | { kind: 'findings-remain'; openFindings: number; findingsText?: string }
  /** A PR step stopped, and the check found its work already (partly) done: carry on, or start again? */
  | {
      kind: 'pr-found';
      prUrl: string | null;
      branchPushed: boolean;
      /** A job across repos (D41, MR7): what the check found for each EXTRA repo, in merge order; `prUrl` and `branchPushed` stay the primary's. Missing for a single-repo job. */
      repos?: { repo: string; prUrl: string | null; branchPushed: boolean }[];
    }
  /** The build is ready, but the claim's Jira writes come first, so colleagues see the ticket picked up before work starts. */
  | { kind: 'claim-first' }
  /** An investigation found the repo the ticket is in: Start there, or Add a repo first if it isn't cloned. */
  | { kind: 'repo-found'; repo: string; why: string }
  /**
   * A single-ticket triage ended with a code fix verdict, and ARIADNE isn't certain which repo the build belongs in (no repo
   * serves the ticket's product, several do, or the product couldn't be read). One card on the Done triage asks: Start there,
   * or Not now. `candidates` are repo names (the product's repos, else every known repo); `why` says what wasn't certain.
   */
  | { kind: 'triage-repo'; candidates: string[]; why: string }
  | CreateRemoteWait
  | ApprovePhaseWait
  | SizeLimitWait
  | DataRequestWait
  | BudgetWait;

/** The run a budget pause held back: exactly what the machine was about to start, so Continue starts it unchanged. */
export interface HeldRun {
  step: StepName;
  session: { mode: 'new' } | { mode: 'resume'; sessionId: string };
  message: string | null;
  /** The run answers a question (the runner reads question.md for it): kept so Continue gives it the same prompt. */
  answering: boolean;
}

/**
 * A budget limit was reached (src/core/budget.ts), so the run that was about to start is held, not killed: nothing is lost,
 * and a held resume keeps its session. `spent` and `max` are in the limit's own unit (dollars, rounds, minutes), `raiseBy`
 * is what Continue adds to that limit, and `handoff` is what has been done so far, from the job's work files. Continue
 * starts the held run; Stop ends the job as Cancel does.
 */
export type BudgetWait = { kind: 'budget'; limit: LimitKey; spent: number; max: number; raiseBy: number; handoff: string; held: HeldRun };

/** A data card's kind: a read (SELECT only) or a fix (a checked UPDATE or DELETE). Both are SQL for a person to run. */
export type DataKind = 'read' | 'fix';

/**
 * A step needs live data: it wrote data-request.md and ended its turn. A person runs the SQL (ARIADNE never touches a
 * database), pastes the result and says "I ran this" (DataRan). `refused`: why the last paste wasn't taken (a connection
 * string, a password or a token); the wait stays.
 */
export type DataRequestWait = { kind: 'data-request'; request: DataKind; database: string; why: string; sql: string; refused?: string };

/** One answered data card: who ran it (the Setup-confirmed Jira account), when, for which ticket, and what came back. */
export interface DataRun {
  at: string;
  by: string;
  ticketKey: string | null;
  kind: DataKind;
  database: string;
  lines: number;
  masked: number;
  cut: boolean;
}

/** Where the "too big for ARIADNE?" card was raised: the same card at each. */
export type SizeAfter = 'understand' | 'plan' | 'build' | 'fix';

/** The agent's own reason for a hand-off (handoff.md's `Summary:` and `Limit:` lines), when no limit measured it. */
export interface SizeReason {
  summary: string;
  limit: string;
}

/**
 * "Too big for ARIADNE?": one card, three points, and the only way a job ends handed off is Nick answering Hand off.
 * Raised after understand (the agent judged it from the ticket and wrote handoff.md: `reason`, `breaches` empty), at plan
 * time (from the plan's or brief's file list), or after build or fix (from the real diff, before review). Hand off or
 * Carry on. `estimated`: the measure is a plan's estimate, not a diff's count.
 */
export type SizeLimitWait = { kind: 'size-limit'; after: SizeAfter; breaches: Breach[]; estimated?: boolean; reason?: SizeReason };

/**
 * A planning job's gate: Nick approves the phase plan (the app then adds it to the project's file: adding), or sends
 * it back with a note. A write that failed keeps the gate, failed with why; Approve tries again.
 */
export type ApprovePhaseWait = { kind: 'approve-phase'; state: 'asking' | 'adding' | 'failed'; error: string | null };

/** Business repos get the guardrails on, personal ones off (repos.ts `guardrailsFor`). */
export type RepoKind = 'business' | 'personal';

/** Where a new repo lives: GitHub under one of Nick's two owners, or an Azure DevOps project. */
export type RemoteHost = 'github' | 'azure-devops';
export const GITHUB_OWNERS = ['Wardy-uk', 'PropertyTechnology'] as const;

/** What a new repo starts with besides README.md, .gitignore and AGENTS.md. */
export type Starter = 'empty' | 'node';

/**
 * "New repo…" in the box: the repo the app makes locally, then on GitHub or Azure DevOps once Nick says yes. `owner`
 * is one of GITHUB_OWNERS, or `<organisation>/<project>` for Azure DevOps.
 */
export interface NewRepoSpec {
  name: string;
  host: RemoteHost;
  owner: string;
  repoKind: RepoKind;
  starter: Starter;
}

/**
 * A new repo is made locally, and its job waits for Nick before anything remote is made: asking, then creating while
 * the app makes the remote and pushes, or failed with why (Yes tries again). The job starts once the remote is there.
 */
export type CreateRemoteWait = { kind: 'create-remote'; state: 'asking' | 'creating' | 'failed'; error: string | null } & NewRepoSpec;

/** The new repo's card, e.g. "Create Wardy-uk/demo on GitHub (private) and push main?". */
export function createRemoteQuestion(spec: NewRepoSpec): string {
  if (spec.host === 'github') return `Create ${spec.owner}/${spec.name} on GitHub (private) and push main?`;
  // Azure DevOps repos are private to the organisation: no "(private)".
  const project = spec.owner.slice(spec.owner.indexOf('/') + 1);
  return `Create ${project}/${spec.name} on Azure DevOps and push main?`;
}

export function hostName(host: RemoteHost): string {
  return host === 'github' ? 'GitHub' : 'Azure DevOps';
}

/** A tool permission prompt from a running session, shown as an approval card. */
export interface PendingApproval {
  id: string;
  tool: string;
  summary: string;
  /** The step's own words for what it is doing (the tool's `description`), when it gave some. Older cards lack it. */
  description?: string;
  /** Why it needs Nick, in his words: what it would do outside the job, or what the safety check made of it. */
  reason?: string;
  /** The safety check's advice, when the app checks prompts. Advice only: Nick answers. */
  verdict?: Verdict;
}

/** How the approvals log records a prompt the app let through with no card: `ran without asking, because <why>`. */
export const RAN_WITHOUT_ASKING = 'ran without asking';

/** Why a logged prompt ran with no card, or null if it was a card. */
export function ranWithoutAsking(answer: string | null): string | null {
  const lead = `${RAN_WITHOUT_ASKING}, because `;
  return answer?.startsWith(lead) ? answer.slice(lead.length) : null;
}

/**
 * A quick claude call's advice on a prompt: allow, deny, or ask (it depends on something only Nick knows); `none` when
 * the check failed or gave no clear answer, with why. `local` when it judged the command stays in the job's copy: with
 * allow and no static reason to ask (asking.ts), the prompt is allowed without a card. `question` and `yes` are its
 * plain words for the card.
 */
export interface Verdict {
  call: 'allow' | 'deny' | 'ask' | 'none';
  local: boolean;
  why: string;
  question?: string;
  yes?: string;
}

export interface Job {
  id: string;
  /** The whole request, as typed. Shown in full only on the job screen. */
  request: string;
  /**
   * The short title (under 60 characters), set once: a ticket job's `<KEY> · <summary>` when it starts, or a free-text
   * job's from understand's brief. Null until then, and in jobs stored before titles: read it through `displayTitle`.
   */
  title: string | null;
  /** One line on what the job is about: the ticket's summary, or understand's. Null until then. */
  summary: string | null;
  kind: JobKind;
  ticketKey: string | null;
  repoPath: string;
  /** The repo's trunk the job starts from (a fresh fetch of it) and its PR targets. Shown on the card from the start. */
  baseBranch: string;
  createdAt: string;

  stage: Stage;
  stageSince: string;
  /** The step in progress, or waiting on Nick. Null when queued, at an open PR, or done. */
  step: StepName | null;
  /** True while a session (or the app's PR step) is actually running. */
  running: boolean;
  /** Session id of the current step, once its session has started. Used to resume it. */
  stepSessionId: string | null;
  /** Long-lived sessions: the author (understand, plan) and the builder (build). Fix starts its own each time. */
  sessions: { author: string | null; builder: string | null };

  /** From brief.md: will someone see this change? Decides the plan gate. */
  visibleChange: boolean | null;
  /** How many review passes have run (1 = review, 2+ = rechecks). */
  reviewPasses: number;
  /** Open findings Nick chose to ship with ("open the PR anyway"). They go into the PR description. */
  acceptedOpenFindings: number;

  waiting: Wait | null;
  approvals: PendingApproval[];
  stopped: { reason: string } | null;
  /**
   * Set when the job ended without a merge: Nick cancelled it, or understand found it doesn't belong in the repo. The
   * card is in Done and its worktrees are removed; the record stays.
   */
  closed: { reason: string } | null;

  prUrl: string | null;
  /** Whether the open PR can merge, read while the job is at the PR with no step on it. Null once it leaves the PR. */
  prMerge: PrMerge | null;
  /** When the job's PR link was set (opened, or an earlier one taken over): What's happening counts PRs opened today. */
  prOpenedAt: string | null;
  /**
   * The PR's title and description, kept where the app couldn't make the PR itself (an on-premises TFS whose REST call
   * failed: `prUrl` is TFS's create-PR page, and `why` says why), for Nick to copy into it. Null otherwise, and in jobs saved before it: read `?? null`.
   */
  prDraft?: PrDraft | null;

  /** The Jira writes proposed for this job, in the order they must be made. Each is Nick's to approve or skip. */
  jiraWrites: JiraWrite[];

  /** The project's planned job this job carries out, or null. Jobs saved before projects lack it: read `?? null`. */
  project?: ProjectLink | null;

  /** A planning job's project and brief; null for any other job. Jobs saved before planning lack it: read `?? null`. */
  planning?: Planning | null;

  /**
   * Set when a done job is cleared from the board: by Nick (`auto` false), or after 7 days in Done (`auto` true). The
   * board and Waiting on you leave it out, its worktrees are removed, and its record stays.
   */
  cleared: { at: string; auto: boolean } | null;

  /**
   * The deploy after the job's PR merged, by the repo's recipe (repos.json `deploy`, `deployAfterMerge`). Null before
   * the merge, for a repo set to `off`, and in jobs saved before deploys: read `?? null`.
   */
  deploy?: Deploy | null;

  /**
   * Merge when checks pass: Nick armed it (with when), and the app merges the PR by itself once the next read finds
   * its required checks passed and no conflict. A failed check, a conflict or a closed PR disarms it. Null otherwise,
   * and in jobs saved before Merge: read `?? null`. Only Nick's answer sets it.
   */
  mergeWhenReady?: { at: string } | null;
  /** The app is merging the PR (`gh pr merge`), since when. Null otherwise: read `?? null`. */
  merging?: { at: string } | null;
  /** Why the last merge failed (gh's reason), until the next Merge or the PR leaves. Null otherwise: read `?? null`. */
  mergeError?: string | null;

  /**
   * The step stopped, or the Jira call failed, because a tool said it is signed out (or isn't installed): at most one
   * hold per tool, since a claude stop and a twg write failure can stand on one job together, each carrying on once its
   * own tool signs in. Each sits beside the stop (claude, gh) or the failed Jira write (twg) it explains, so
   * `waitsOnYou` already counts it; the board shows it in their place, as "twg is signed out: sign in again". A hold
   * goes once its tool says it is signed in (SignedIn), or with an answer by hand. Read through `holdsOf`/`holdOn`.
   */
  signIn?: SignInHold[];

  /**
   * Each Claude step's friction note, as it ended (`friction.md`: cards it kept hitting, unclear parts of the brief,
   * workarounds; `none` when there was nothing). Raised as one feedback item when the job enters Done. Missing in jobs
   * saved before it: read through `frictionNotesOf`.
   */
  friction?: FrictionNote[];

  /**
   * Nick marked the job hard (the box, a planned job's `"hard": true`, or the job screen while no step runs): build and
   * fix run on Opus, high (src/core/models.ts). Missing in jobs saved before it: read `?? false`.
   */
  hard?: boolean;
  /**
   * The job's project says `"bypassHandoff": true`: the `size-limit` card is never raised, the job carries on as if Nick
   * had pressed Carry on (each pass recorded on `sizeOverrides`). Read `?? false`; the machine never reads a project file.
   */
  sizeBypass?: boolean;
  /**
   * The lean lane (D58; src/core/lean.ts): the app writes the brief itself, so no understand, plan or recheck runs, and the
   * review is on its own row. Set at launch from the project's or the planned job's `"lean"`, only where true; whether it
   * applies is `leanOf`. Read `?? false`.
   */
  lean?: boolean;
  /**
   * Set only by a triage run's jobs (src/runner/triagerun.ts): a bulk triage carries a code fix on into a build only once Nick has
   * approved its verdict (`triageCarriesOn`), and drafts no Jira card at its verdict (the run's Approve does,
   * `TriageVerdictApproved`, which also carries a code fix on). Only where true; read `?? false`.
   */
  bulk?: true;
  /**
   * A triage's code fix carried on as this ticket job (`TriageHandedOn`): the new job's id and the repo's name. Set once; the
   * one record that stops a second job starting. Only where set; read `?? null`.
   */
  handedOn?: { jobId: string; repoName: string } | null;
  /**
   * Nick pressed Not now on the triage's which-repo card (`TriageRepoLater`): the app doesn't raise the card again at the next
   * start. Only where true; read `?? false`.
   */
  carryLater?: true;
  /**
   * Nick approved a bulk run's triage verdict from the run's review list (`TriageVerdictApproved`), which is what drafts its
   * Jira card. `original` is the verdict word and next step as the triage wrote them, only when he corrected them (the outcome
   * then holds his). Only where set; read `?? null`.
   */
  triageReview?: { at: string; by: string; original: { verdict: VerdictWord; nextStep: string } | null };
  /**
   * The risk tier (src/core/risk.ts): the plan's proposal (shown only), the tier ARIADNE decided from the files the branch
   * changes after build and each fix (never from size or a model's word), and what happened after it (findings, fix
   * rounds, send-backs, reopened), for the low-against-normal comparison. A low job's review runs on its own, cheaper row.
   * Read `?? null`; missing in jobs saved before it.
   */
  risk?: RiskRecord | null;
  /** The steps Nick chose Retry on Opus for: they run on Opus, high, on this job from then on. Read `?? []`. */
  opusSteps?: ModelStep[];
  /**
   * Each Claude step run that stopped the job, with the model it ran on (claude failing, or the step's check stopping
   * it; never an interruption, a cancel or a sign-in hold). Two on a model other than Opus offer Retry on Opus. Read `?? []`.
   */
  stepFailures?: StepFailure[];

  /**
   * How the job ended when it wasn't a merge or a cancel: an Answer (a non-code ticket's finding.md) or a Hand off (too
   * big for ARIADNE: handoff.md, its branch kept). Both are in Done with `closed` null, so anything that reads "Done and
   * not closed" as merged must check this too (`isAnswered`, `isHandedOff`). Null otherwise, and in jobs saved before it:
   * read `?? null`.
   */
  outcome?: JobOutcome | null;
  /**
   * The questions its finding put to Nick, with his answers (`FindingQuestionAnswered`), kept with the finding so the job screen
   * and the project row show what was decided. Missing or empty for every job whose finding asked nothing: read `?? []`.
   */
  questions?: FindingQuestion[];
  /** Understand's triage, from brief.md's `Outcome:` and `Why:` lines. Null before it, and in older jobs: read `?? null`. */
  triage?: Triage | null;
  /** The plan's file count against the limits, from its (or the brief's) `## Files` list, for the plan card. Read `?? null`. */
  planSize?: PlanSize | null;
  /** Each time Nick (or the engineer) carried on past a size limit: who, when and what. Read `?? []`. */
  sizeOverrides?: SizeOverride[];
  /**
   * A multi-repo job's repos and each one's `test` command when its build or fix last ended (`null`: none, so "not run" for that
   * repo only: the size card and the PR body say so). Missing for a single-repo job. Read `?? []`.
   */
  repoTests?: RepoTests[];
  /**
   * The builder's Done-when report as the app read it (src/core/delivery.ts): each item met, partly met or not met, any "stopped at"
   * statement, and Nick's decision once he has made one. A report with an item short of met makes the job Partial: it waits on Nick
   * (`waitsOnYou`) and holds its project dependants until he adds a follow-up or accepts the gap. Only where a build ended with a
   * report; a job saved before it, or a fully met one, behaves as it always did. Read `?? null`.
   */
  delivery?: Delivery | null;
  /** Each data card answered ("I ran this"): a fix card is offered only once a read is here. The result is never kept. Read `?? []`. */
  dataRuns?: DataRun[];
  /**
   * A mirror (a repo's `mirrors` in repos.json) the app couldn't push to, or whose trunk has diverged: one card each, by
   * remote and kind. They count in `waitsOnYou`. Read through `mirrorIssuesOf` (`?? []`).
   */
  mirrorIssues?: MirrorIssue[];
  /**
   * The extra repos of a multi-repo job (D41, docs/multi-repo.md): up to two, after the primary (`repoPath`, `baseBranch`
   * and the PR fields above stay the primary's). Nothing adds one yet. Read through `extrasOf` (`?? []`).
   */
  extras?: ExtraRepo[];
  /**
   * The extra repo whose PR Bring up to date is working on (D41, MR7): set with the update step and gone when it ends or is left.
   * Missing means the primary's (and always for a single-repo job, whose JSON never carries it).
   */
  updateRepo?: string;
  /**
   * A job across repos' merge chain (D41, MR8): Merge all, or Merge when checks pass armed for every repo, is going, or has stopped at a
   * repo. Present only for a job with extras and only once a chain was started; a single-repo job's JSON never carries it.
   */
  chain?: MergeChain | null;
  /** What Continue has added to each budget limit on this job (see `budget.ts`). Read `?? {}`. */
  budgetExtra?: Limits;
  /** How many times each budget limit has paused this job: the scorecard's budget hits. Read `?? {}`. */
  budgetHits?: Partial<Record<LimitKey, number>>;
}

/**
 * Something wrong with a mirror remote. `push`: the job's branch didn't reach it. `trunk`: the merged trunk couldn't be
 * pushed to it. `diverged`: its trunk isn't behind the PR remote's, so nothing was pushed (never forced). `branch` is the
 * branch of a failed `push`.
 */
export interface MirrorIssue {
  remote: string;
  kind: 'push' | 'trunk' | 'diverged';
  why: string;
  branch?: string;
}

/** The job's mirror issues, for a job saved before them. */
export function mirrorIssuesOf(job: Job): MirrorIssue[] {
  return job.mirrorIssues ?? [];
}

/** A mirror card's words: "Mirror to gh failed: <why>", or "Mirror gh's trunk has diverged: nothing was pushed". */
export function mirrorLine(issue: MirrorIssue): string {
  if (issue.kind === 'diverged') return `Mirror ${issue.remote}'s trunk has diverged: nothing was pushed`;
  return `Mirror to ${issue.remote} failed: ${issue.why}`;
}

/** Retry is offered for a failed push, never for a diverged trunk (that needs Nick to bring it back in line by hand). */
export function mirrorRetryable(issue: MirrorIssue): boolean {
  return issue.kind !== 'diverged';
}

/** What triage decided: a code change small enough for ARIADNE, an answer, or a hand off to proper dev. */
export type TriageOutcome = 'change' | 'answer' | 'handoff';
export interface Triage {
  outcome: TriageOutcome;
  why: string;
}

/** The plan card's measure of the plan's file list, with the limits it was held to. */
export interface PlanSize {
  measure: SizeMeasure;
  /** The limits it was held to (the project's Options setting, the repo's `small`, or the defaults); null is no limit. A job saved before holds numbers only. */
  limits: { files: number | null; lines: number | null };
  /**
   * A multi-repo job (D41, MR5): each repo measured against its own limits and the whole job against `JobLimits`; `measure` and
   * `limits` above are then the whole job's. Missing for a single-repo job, whose plan size is stored exactly as it was.
   */
  job?: JobMeasure;
}

/**
 * "Too big" carried on past: who said so, when, after which step, and the breaches (or, after understand, the agent's
 * reason). The breaches lift those limits for the job; a reason lifts nothing measured. The model, effort and Hard
 * flag are never changed by it.
 */
export interface SizeOverride {
  at: string;
  by: string;
  after: SizeAfter;
  breaches: Breach[];
  reason?: SizeReason;
}

/** Which limits the job has carried on past. */
export function liftedLimits(job: Job): LimitKind[] {
  return (job.sizeOverrides ?? []).flatMap((o) => o.breaches.map((b) => b.limit));
}

/**
 * An answer: a non-code ticket's finding.md, shown on the job. A hand off: too big for ARIADNE, so handoff.md says where
 * it lives, what is involved and why; `branch` is the job's branch and commit when it has work (null until the app has
 * committed it, and with no work), kept for proper dev.
 */
export type JobOutcome =
  /** `approvedAt`: Nick answered every question of its finding ("answered and approved"); missing for an ordinary answer, or one he left with Not now. */
  | { kind: 'answer'; at: string; summary: string; approvedAt?: string }
  | { kind: 'handoff'; at: string; summary: string; limit: string; branch: { name: string; sha: string | null } | null }
  /** A triage's one verdict (src/core/triage.ts), with its confidence, evidence and next step. `summary` is the verdict's own. */
  | { kind: 'verdict'; at: string; summary: string; verdict: TriageVerdict };

/** A triage that ended with its verdict. Neither answered nor handed off, and never merged. */
export function isTriaged(job: Job): boolean {
  return job.outcome?.kind === 'verdict';
}

/**
 * Whether a triage's code fix carries on into a ticket job: a triage that ended with a `code-fix` verdict, on one ticket, that
 * hasn't carried on already. A single ticket's carries on at its verdict; a bulk run's only once Nick has approved it from the
 * run's review list (`triageReview`), so a verdict he hasn't approved, or one he skipped, never starts a job. The verdict it
 * tests is the approved one, so a correction away from code-fix stops it and one to code-fix starts it. The one test the machine
 * (which emits `StartFromTriage`) and the runner (which runs it, and so can't start a second job on a replay) share.
 */
export function triageCarriesOn(job: Job): boolean {
  return (
    job.kind === 'triage' &&
    (job.bulk !== true || (job.triageReview ?? null) !== null) &&
    job.ticketKey !== null &&
    job.outcome?.kind === 'verdict' &&
    job.outcome.verdict.verdict === 'code-fix' &&
    (job.handedOn ?? null) === null
  );
}

/**
 * An answer Nick approved by answering every question its finding asked. A project counts it as done, as a merge: it ended,
 * but with what the planned job was for. An ordinary answer, or one he left with Not now, is not this.
 */
export function isApprovedAnswer(job: Job): boolean {
  return job.outcome?.kind === 'answer' && job.outcome.approvedAt !== undefined;
}

export function isHandedOff(job: Job): boolean {
  return job.outcome?.kind === 'handoff';
}

export function isAnswered(job: Job): boolean {
  return job.outcome?.kind === 'answer';
}

export interface StepFailure {
  step: ModelStep;
  model: string;
}

export interface FrictionNote {
  step: StepName;
  note: string;
}

/** The job's friction notes: none for a job saved before them. */
export function frictionNotesOf(job: Job): FrictionNote[] {
  return Array.isArray(job.friction) ? job.friction : [];
}

/** The job's sign-in holds: none for a job saved before them (or held on one tool, as a single object, before lists). */
export function holdsOf(job: Job): SignInHold[] {
  const v = job.signIn as SignInHold[] | SignInHold | null | undefined;
  return Array.isArray(v) ? v : v ? [v] : [];
}

/** The job's hold on one tool, or null. */
export function holdOn(job: Job, tool: SignInHold['tool']): SignInHold | null {
  return holdsOf(job).find((h) => h.tool === tool) ?? null;
}

/** When a merged PR deploys: at once, once Nick says yes on the card, or never. */
export type DeployMode = 'auto' | 'card' | 'off';

/** A full or short commit sha, the only thing ever put into a recipe's command or a git argument from a merge. */
export function isSha(text: string): boolean {
  return /^[0-9a-f]{7,40}$/i.test(text);
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** One recipe step (src/core/deploy.ts) as a merged job's deploy shows it. */
export interface DeployStepRecord {
  /** The step's name in the recipe. */
  line: string;
  state: 'pending' | 'running' | 'ok' | 'skipped' | 'failed';
  /** A skipped step's why, or a failed step's why and a command's last output; the whole of it is in the log. */
  output: string | null;
}

/**
 * - asking: the card waits on Nick (`card` repos); running: the recipe is running; done; failed: waits on Nick with Retry;
 * - not-now: Nick said Not now, so nothing waits, and the job screen keeps Deploy now;
 * - none: the repo has no recipe: nothing ran, and the job says so.
 */
export type DeployState = 'asking' | 'running' | 'done' | 'failed' | 'not-now' | 'none';

export interface Deploy {
  /** The merge commit. Null until it is read from the PR (a merge marked by hand), or when it couldn't be read. */
  sha: string | null;
  /** The repo by the name Nick uses for it. */
  repo: string;
  /** The recipe ends by restarting ARIADNE: the card asks "Restart ARIADNE with <sha>?". */
  restart: boolean;
  /** State `none` because this app is an installed copy: ARIADNE's own jobs reach it in a release, not a restart. */
  byRelease?: boolean;
  state: DeployState;
  steps: DeployStepRecord[];
  /** The log of the current attempt, under <data>/deploys/: null from a (re)start until the attempt has made its file. */
  log: string | null;
  /** Why it failed, in a line. */
  error: string | null;
  /** While restart-self waits: how many steps are still running; 0 once none is and ARIADNE is restarting. Null otherwise. */
  waitingFor: number | null;
  /**
   * When restart-self began waiting for running steps (the hold), or null while it isn't. Missing in deploys saved
   * before it: read `?? null`.
   */
  heldSince?: string | null;
  /** restart-self found ARIADNE already runs this commit (or a later one), so it didn't restart. Read `?? false`. */
  alreadyRunning?: boolean;
  /**
   * Nick chose Force restart now on the card: when restart-self is reached, the runner stops any step still
   * running instead of waiting for it. Set by a yes answer each time (a plain Yes or Retry clears it). Read `?? false`.
   */
  force?: boolean;
  /**
   * Said while the card asks, before Deploy now is pressed: the checkout has something that would stop the deploy's
   * first step (the runner's preflight). Goes when the deploy starts. Read `?? null`.
   */
  warning?: string | null;
  /** The deploy failed on ff-trunk's refusal of the checkout; the runner re-checks, and the card turns back when it clears. Read `?? false`. */
  checkoutBlocked?: boolean;
  /**
   * Why a failed deployedSha check failed (src/core/deploy.ts `diagnoseLive`): the same content under another commit id
   * (Realign is offered), commits only the host has (never reset), or couldn't tell. Set with the failure; goes when
   * the deploy starts again. Read `?? null`.
   */
  diagnosis?: LiveDiagnosis | null;
  /** Nick pressed Realign: the host's branch is being moved (state `running`), and the deploy runs again once it has. Read `?? false`. */
  realigning?: boolean;
  /** Every Realign tried on this deploy, oldest first: what ran and what came of it. Kept across attempts. Read `?? []`. */
  realigns?: RealignRecord[];
}

/** restart-self is waiting for running steps to end (the queue held meanwhile). */
export function restartHeld(d: Deploy | null | undefined): boolean {
  return d?.state === 'running' && d.waitingFor !== null && d.waitingFor > 0;
}

/** The deploy card's question: "Deploy 1a2b3c4 of neuro?" or "Restart ARIADNE with 1a2b3c4?". */
export function deployQuestion(d: Deploy): string {
  const at = d.sha === null ? 'the merge' : shortSha(d.sha);
  return d.restart ? `Restart ARIADNE with ${at}?` : `Deploy ${at} of ${d.repo}?`;
}

/** The deploy waits on Nick: its card, or a failed run to retry. */
export function deployWaits(job: Job): boolean {
  const asks = (d: Deploy | null | undefined): boolean => d?.state === 'asking' || d?.state === 'failed';
  // A job across repos also waits on each extra repo's own deploy (D41, MR8); a single-repo job has none.
  return asks(job.deploy) || (job.extras ?? []).some((x) => asks(x.pr?.deploy));
}

/** A job across repos' merge chain stopped at a repo (D41, MR8): a card Nick answers, so the job waits on him. */
export function chainStopped(job: Job): boolean {
  return (job.chain ?? null)?.stopped != null;
}

/** The link from a job to the planned job it carries out (src/core/project.ts). */
export interface ProjectLink {
  project: string;
  plannedId: string;
}

/**
 * The app's record says the job's PR is still open: it ended at the PR by being cancelled, not merged (a merge is the
 * only other way to Done with a PR link). It isn't read live, so it may ask about a PR closed by hand; never the reverse.
 */
export function prStillOpen(job: Job): boolean {
  return job.stage === 'done' && job.closed !== null && job.prUrl !== null;
}

/** When the app proposes Jira writes: the job starts, its PR opens, its PR is merged, a finding or a triage verdict comes. */
export type JiraMoment = 'claim' | 'pr' | 'merged' | 'finding' | 'verdict';

/**
 * One write to Jira, shown on the card before it is made. Never made without Nick's approval in this job.
 * - assign: `value` is the account to assign to;
 * - transition: `value` is the status to move to, with `comment` carried by the transition if not null;
 * - internal-note: `value` is the note (NT only), read back once written: it must come back internal;
 * - comment: `value` is an ordinary comment, ND only (ND has no customer access); the runner refuses it on any other
 *   ticket, so a customer-facing ticket never gets a public comment. A finding's answer on an ND ticket;
 * - labs: Worked on by Labs = yes (NT only), with every NT the job writes to;
 * - read: not a write. Reading Jira to draft a moment's writes failed; `value` is the moment, to try again.
 */
export interface JiraWrite {
  id: string;
  ticket: string;
  kind: 'assign' | 'transition' | 'internal-note' | 'comment' | 'labs' | 'read';
  value: string;
  comment: string | null;
  /** What the card says it will do. */
  title: string;
  state: 'proposed' | 'writing' | 'done' | 'skipped' | 'failed';
  /** What happened, or why it failed. */
  result: string | null;
  /** Claude is revising `value` after a follow-up from Nick; nothing can be posted or skipped meanwhile. Read `?? false`. */
  revising?: boolean;
  /** Why the last revision failed (the draft is as it was). Read `?? null`. */
  reviseError?: string | null;
  /** Earlier texts of `value`, oldest first, kept when a revision replaces it. Read `?? []`. */
  drafts?: string[];
  /** The text the running revision started from: Nick's box as he had it. Kept into `drafts` once the revision is back. */
  revisedFrom?: string | null;
}

export const revisingOf = (w: JiraWrite): boolean => w.revising ?? false;
export const reviseErrorOf = (w: JiraWrite): string | null => w.reviseError ?? null;
export const draftsOf = (w: JiraWrite): string[] => w.drafts ?? [];

/** The writes whose text Claude drafted and can revise: the card's note box. Never a write that only sets a field. */
export const REVISABLE_KINDS: readonly JiraWrite['kind'][] = ['internal-note', 'comment'];
export const canRevise = (w: JiraWrite): boolean => REVISABLE_KINDS.includes(w.kind);

/** The write Nick answers next: writes are made in order, so it is the first not yet done or skipped. */
export function nextJiraWrite(job: Job): JiraWrite | null {
  return job.jiraWrites.find((w) => w.state !== 'done' && w.state !== 'skipped') ?? null;
}

/** A draft with a gap only Nick can fill, written in square brackets, is never approvable. */
export function hasGap(text: string): boolean {
  return /\[[^\]\n]+\]/.test(text);
}

export interface NewJob {
  id: string;
  request: string;
  title?: string | null;
  summary?: string | null;
  kind: JobKind;
  ticketKey?: string | null;
  repoPath: string;
  baseBranch: string;
  project?: ProjectLink | null;
  planning?: Planning | null;
  /**
   * A wait the job starts with: a new repo's create-remote card, or a planned job's questions. The scheduler starts no
   * job that waits.
   */
  waiting?: Wait | null;
  /** Build and fix on Opus, high. */
  hard?: boolean;
  /** The project carries on past the size card for every job (`bypassHandoff`). */
  sizeBypass?: boolean;
  /** The lean lane: see `Job.lean`. */
  lean?: boolean;
  /** Set only by a bulk run's triage: see `Job.bulk`. */
  bulk?: true;
}

export function createJob(input: NewJob, at: string): Job {
  return {
    id: input.id,
    request: input.request,
    title: input.title ?? null,
    summary: input.summary ?? null,
    kind: input.kind,
    ticketKey: input.ticketKey ?? null,
    repoPath: input.repoPath,
    baseBranch: input.baseBranch,
    createdAt: at,
    stage: 'queued',
    stageSince: at,
    step: null,
    running: false,
    stepSessionId: null,
    sessions: { author: null, builder: null },
    visibleChange: null,
    reviewPasses: 0,
    acceptedOpenFindings: 0,
    waiting: input.waiting ?? null,
    approvals: [],
    stopped: null,
    closed: null,
    prUrl: null,
    prMerge: null,
    prOpenedAt: null,
    prDraft: null,
    jiraWrites: [],
    project: input.project ?? null,
    planning: input.planning ?? null,
    cleared: null,
    deploy: null,
    mergeWhenReady: null,
    merging: null,
    mergeError: null,
    signIn: [],
    hard: input.hard ?? false,
    ...(input.sizeBypass === true ? { sizeBypass: true } : {}),
    ...(input.lean === true ? { lean: true } : {}),
    ...(input.bulk === true ? { bulk: true as const } : {}),
    opusSteps: [],
    stepFailures: [],
  };
}

/**
 * The one rule for "waits on you". The board, the Waiting on you strip and notifications all use this,
 * so no two parts of the app can disagree about it. A stopped card needs Nick too, so it counts: no silent stops.
 *
 * Phase 2: when "waiting on a colleague" arrives, it must not be a `Wait` counted here. Split it out then.
 */
export function waitsOnYou(job: Job): boolean {
  // A cleared job is off the board: the machine won't clear one that waits, and this keeps it so.
  if (job.cleared !== null) return false;
  const write = nextJiraWrite(job);
  // While the app makes a new repo's remote, the app is the one working, as with a Jira write being made.
  // Likewise while it adds an approved phase to the project's file.
  const appWorking =
    (job.waiting?.kind === 'create-remote' && job.waiting.state === 'creating') ||
    (job.waiting?.kind === 'approve-phase' && job.waiting.state === 'adding');
  return (
    (job.waiting !== null && !appWorking) ||
    job.approvals.length > 0 ||
    job.stopped !== null ||
    (write !== null && (write.state === 'proposed' || write.state === 'failed')) ||
    deployWaits(job) ||
    chainStopped(job) ||
    mirrorIssuesOf(job).length > 0 ||
    // A job that delivered less than its Done-when asked for: Nick adds a follow-up or accepts the gap (src/core/delivery.ts).
    partialHeld(job)
  );
}

export function stageOf(step: StepName): Stage {
  switch (step) {
    case 'understand':
      return 'understanding';
    case 'plan':
    case 'plan-phase':
      return 'plan';
    case 'build':
    // Bring up to date is building again: the card leaves the PR column while it runs, and goes back once pushed.
    case 'update':
      return 'building';
    case 'review':
    case 'fix':
    case 'recheck':
      return 'review';
    case 'open-pr':
    case 'check-pr':
    case 'leave-update':
      return 'pr';
  }
}

/**
 * The job has an open PR: at the PR, or bringing it up to date (which runs in Building), so a refusal meanwhile says
 * the update is on the job, not that no PR is open.
 */
export function hasOpenPr(job: Job): job is Job & { prUrl: string } {
  return job.prUrl !== null && (job.stage === 'pr' || job.step === 'update');
}

/** The PR conflicts with its trunk, by the last read: the trunk and the files. Null otherwise, or away from the PR. */
export function conflictOf(job: Job): { trunk: string; files: string[] } | null {
  if (job.stage !== 'pr' || job.prUrl === null || job.prMerge?.state !== 'conflicts') return null;
  return { trunk: job.baseBranch, files: job.prMerge.files };
}
