// The job model. A job is one card: one request, one worktree, several short sessions.
// Everything here is plain data, so a job round-trips through JSON (and SQLite) unchanged.

/** The board's columns. */
export type Stage = 'queued' | 'understanding' | 'plan' | 'building' | 'review' | 'pr' | 'done';

/**
 * The steps a job runs. Each Claude step is its own short session; `open-pr` is done by the app itself.
 * - author session (A): understand, plan
 * - builder session (B): build, fix
 * - a fresh reviewer session each time: review, recheck
 */
// open-pr and check-pr are done by the app itself. check-pr is read-only: it runs before retrying a PR step
// that stopped, so nothing is pushed or opened twice.
export type StepName = 'understand' | 'plan' | 'build' | 'review' | 'fix' | 'recheck' | 'open-pr' | 'check-pr';

/**
 * - ticket: a ticket's fix, in the repo picked; build: plain words, in the repo picked;
 * - investigate: a ticket whose repo Nick doesn't know yet. Only understand runs, with no repo and no worktree (its
 *   `repoPath` and `baseBranch` are empty). It ends with the repo it's in, "not a code job", or a question.
 */
export type JobKind = 'ticket' | 'build' | 'investigate';

/** Something only Nick can settle. While a job has one, it waits on him. */
export type Wait =
  | { kind: 'question'; text: string }
  | { kind: 'approve-plan' }
  | { kind: 'open-pr' }
  | { kind: 'findings-remain'; openFindings: number }
  /** A PR step stopped, and the check found its work already (partly) done: carry on, or start again? */
  | { kind: 'pr-found'; prUrl: string | null; branchPushed: boolean }
  /** An investigation found the repo the ticket is in: Start there, or Add a repo first if it isn't cloned. */
  | { kind: 'repo-found'; repo: string; why: string };

/** A tool permission prompt from a running session, shown as an approval card. */
export interface PendingApproval {
  id: string;
  tool: string;
  summary: string;
  /** The step's own words for what it is doing (the tool's `description`), when it gave some. Older cards lack it. */
  description?: string;
  /** Why it needed Nick: the always-ask commands it runs, or that the step's rules don't cover it. Older cards lack it. */
  reason?: string;
  /** The safety check's advice, when the app checks cards. Advice only: Nick still answers. */
  verdict?: Verdict;
}

/**
 * A quick claude call's advice on a card: allow, deny, or ask (it depends on something only Nick knows). `checking`
 * while it runs; `none` when the check failed or gave no clear answer, with why.
 */
export interface Verdict {
  call: 'checking' | 'allow' | 'deny' | 'ask' | 'none';
  why: string;
}

export interface Job {
  id: string;
  request: string;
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
  /** Long-lived sessions: the author (understand, plan) and the builder (build, fix). */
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

  /** The Jira writes proposed for this job, in the order they must be made. Each is Nick's to approve or skip. */
  jiraWrites: JiraWrite[];
}

/** When the app proposes Jira writes: the job starts, its PR opens, its PR is merged. */
export type JiraMoment = 'claim' | 'pr' | 'merged';

/**
 * One write to Jira, shown on the card before it is made. Never made without Nick's approval in this job.
 * - assign: `value` is the account to assign to;
 * - transition: `value` is the status to move to, with `comment` carried by the transition if not null;
 * - internal-note: `value` is the note (NT only), read back once written: it must come back internal;
 * - labs: Worked on by Labs = yes (NT only), with every NT the job writes to;
 * - read: not a write. Reading Jira to draft a moment's writes failed; `value` is the moment, to try again.
 */
export interface JiraWrite {
  id: string;
  ticket: string;
  kind: 'assign' | 'transition' | 'internal-note' | 'labs' | 'read';
  value: string;
  comment: string | null;
  /** What the card says it will do. */
  title: string;
  state: 'proposed' | 'writing' | 'done' | 'skipped' | 'failed';
  /** What happened, or why it failed. */
  result: string | null;
}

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
  kind: JobKind;
  ticketKey?: string | null;
  repoPath: string;
  baseBranch: string;
}

export function createJob(input: NewJob, at: string): Job {
  return {
    id: input.id,
    request: input.request,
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
    waiting: null,
    approvals: [],
    stopped: null,
    closed: null,
    prUrl: null,
    jiraWrites: [],
  };
}

/**
 * The one rule for "waits on you". The board, the Waiting on you strip and notifications all use this,
 * so no two parts of the app can disagree about it. A stopped card needs Nick too, so it counts: no silent stops.
 *
 * Phase 2: when "waiting on a colleague" arrives, it must not be a `Wait` counted here. Split it out then.
 */
export function waitsOnYou(job: Job): boolean {
  const write = nextJiraWrite(job);
  return (
    job.waiting !== null ||
    job.approvals.length > 0 ||
    job.stopped !== null ||
    (write !== null && (write.state === 'proposed' || write.state === 'failed'))
  );
}

export function stageOf(step: StepName): Stage {
  switch (step) {
    case 'understand':
      return 'understanding';
    case 'plan':
      return 'plan';
    case 'build':
      return 'building';
    case 'review':
    case 'fix':
    case 'recheck':
      return 'review';
    case 'open-pr':
    case 'check-pr':
      return 'pr';
  }
}
