// The state machine that moves a card on. Pure: it takes a job and an event and returns the new job
// and the effects the runner must carry out. No I/O, no clock (callers pass `at`), so every move is
// unit-tested. This is the part Theseus spread across leads and duties.

import { type LimitKey, budgetLine, limitWords } from './budget.js';
import { type DataRequest, checkResult, dataMessage, dataWaitLine } from './datacard.js';
import { type DeliveryDecision, type DeliveryRead, isDecided, isPartial, partialHeld, unmetOf } from './delivery.js';
import type { LiveDiagnosis, RealignRecord } from './deploy.js';
import type { DraftWrite } from './jira.js';
import { chainStepNow, checksPending, mergeAllBlock, mergeBlock, mergeGivesUp } from './merge.js';
import {
  type DataRun,
  type Deploy,
  type DeployStepRecord,
  type HeldRun,
  type JiraMoment,
  type JiraWrite,
  type Job,
  type SizeLimitWait,
  type SizeOverride,
  type JobOutcome,
  type MirrorIssue,
  type PendingApproval,
  type PlanSize,
  type PrChecks,
  type PrDraft,
  type PrMerge,
  type PrState,
  type Stage,
  type StepName,
  type Triage,
  type Wait,
  canRevise,
  createRemoteQuestion,
  deployQuestion,
  draftsOf,
  frictionNotesOf,
  hasGap,
  hasOpenPr,
  holdOn,
  holdsOf,
  isHandedOff,
  isSha,
  hostName,
  isApprovedAnswer,
  isPlainKind,
  liftedLimits,
  mirrorIssuesOf,
  mirrorLine,
  mirrorRetryable,
  nextJiraWrite,
  prStillOpen,
  restartHeld,
  revisingOf,
  shortSha,
  stageOf,
  triageCarriesOn,
} from './job.js';
import { cutFindings, stillOpenLine } from './findings.js';
import { leanOf } from './lean.js';
import { type MergeChain, allSettled, baseOf, chainStopLine, deployOfRepo, deploySettled, extraNamed, extrasOf, nameOfSlot, prOf, repoMerged, slotOfName, withExtraPr, withRepoPr } from './multirepo.js';
import { isModelStep, retryOnOpusOffered } from './models.js';
import { type FindingAnswer, type FindingQuestion, type ParsedQuestion, asked, carryAnswers, firstOpen } from './questions.js';
import { type TriageVerdict, type Verdict, verdictLead } from './triage.js';
import { type RiskProposal, bumped, withDecision, withProposal } from './risk.js';
import { type SignInHold, type SignInTool, signInLine } from './signin.js';
import type { RepoTests } from './repotests.js';
import { type Breach, type JobMeasure, type LimitKind, type SizeLimits, type SizeMeasure, SIZE_STOP_REASON, breachesOf, ceilingOf, jobBreachesOf, jobLiftedAfterFix, jobTotalMeasure, sizeWhyLine } from './size.js';

/** The steps the app carries out itself, with no Claude session. */
type AppStep = 'open-pr' | 'check-pr' | 'leave-update';

export type ClaudeStep = Exclude<StepName, AppStep>;

function isClaudeStep(step: StepName | null): step is ClaudeStep {
  return step !== null && step !== 'open-pr' && step !== 'check-pr' && step !== 'leave-update';
}

export type SessionPlan = { mode: 'new' } | { mode: 'resume'; sessionId: string };

export type Effect =
  /** Start or resume a headless Claude session for a step. `message` is extra input: an answer, feedback. */
  | { type: 'RunStep'; step: ClaudeStep; session: SessionPlan; message: string | null }
  /**
   * The app opens the PR, pushing the branch first unless told not to. When `openFindings` > 0 (Nick chose
   * "open the PR anyway"), the PR description lists the reviewer's open findings from findings.md.
   * Ends with StepEnded for 'open-pr'.
   */
  | { type: 'OpenPr'; pushBranch: boolean; openFindings: number }
  /**
   * Read-only: is the job's branch on the remote, and is a PR already open from it?
   * Ends with StepEnded for 'check-pr', with `branchPushed` and `prUrl`.
   */
  | { type: 'CheckPr' }
  /**
   * Move the job's worktree onto a fresh fetch of another base branch. Only before anything is built, so no code is
   * lost. The runner does nothing if the worktree doesn't exist yet: it is then made from `job.baseBranch`.
   */
  | { type: 'MoveBase'; branch: string }
  /** Pass Nick's answer back to the session's permission prompt. */
  | { type: 'AnswerApproval'; id: string; allow: boolean }
  /**
   * The job has ended without a merge: deny its open approvals, stop its running step and wait for it to exit, then
   * remove its worktrees through safe-remove. The branch and the job's record stay.
   */
  | { type: 'CloseJob'; approvals: string[] }
  /** A done job was cleared from the board: remove any worktree it still has through safe-remove. The record stays. */
  | { type: 'RemoveWorktrees' }
  /** Read the job's ticket and propose the moment's Jira writes. Ends with JiraWritesProposed or JiraReadFailed. */
  | { type: 'ProposeJira'; moment: JiraMoment }
  /** Make one Jira write Nick approved, and read it back. Ends with JiraWriteEnded. */
  | { type: 'WriteJira'; write: JiraWrite }
  /**
   * Ask Claude, in the session that read the ticket, to revise a drafted note or comment (`text` is the card's text as
   * Nick has it now, hand edits included). Writes nothing anywhere: the run has Read, Grep and Glob only. Ends with
   * JiraWriteRevised.
   */
  | { type: 'ReviseJira'; id: string; text: string; instruction: string }
  /**
   * Read now, past the throttle, whether the job's PR can merge. Only reads the host. Ends with PrMergeRead. `repo` (D41, MR7): the
   * extra repo whose PR to read; missing is the primary's, and a single-repo job's effect never carries it.
   */
  | { type: 'ReadPrMerge'; repo?: string }
  /**
   * Leave it as it was: abort Bring up to date's merge and put the job's branch back where it was before it, in the
   * worktree only. Nothing is pushed. Ends with StepEnded for 'leave-update'.
   */
  | { type: 'AbortMerge' }
  /**
   * Make the new repo's remote (GitHub or Azure DevOps, from the job's create-remote wait), push main, and add the
   * repo to repos.json. Each part already done is skipped, so a retry is safe. Ends with RemoteCreated.
   */
  | { type: 'CreateRemote' }
  /**
   * The PR merged: read the repo's deploy settings (repos.json), and for a recipe to run, the merge commit from the PR
   * when `sha` is null. Ends with DeployPlanned, or with nothing for a repo set to `off`.
   */
  | { type: 'PlanDeploy'; sha: string | null; /** A job across repos (MR8): the extra repo whose deploy to plan; missing is the primary's, and a single-repo job's effect never carries it. */ repo?: string }
  /**
   * Run the repo's deploy recipe from its first step, on `sha` (read from the PR first when null). Reports each step
   * with DeployProgress and ends with DeployEnded.
   */
  | { type: 'Deploy'; sha: string | null; repo?: string }
  /**
   * Nick's Realign on a failed deployedSha check (DeployRealign): re-read the host, and only if it still shows the same
   * content under another commit id, push `to` to the host and move its one branch from `live` to `to`
   * (`realignHost`, never forced). Ends with DeployRealigned.
   */
  | { type: 'Realign'; live: string; to: string; repo?: string }
  /**
   * A planning job's phase plan is approved: check plan.md again against the project's file as it is now, and add the
   * phase to it (a new file for a new project), all or nothing. Ends with PhaseAdded.
   */
  | { type: 'AddPhase' }
  /**
   * Merge the job's PR on GitHub (`gh pr merge --merge`), then read its merge commit. Ends with MergeEnded. Emitted only
   * for Nick's Merge (MergePr) or a read that finds the checks passed on a job he armed (MergeWhenReady).
   */
  | { type: 'MergePr' }
  /**
   * One repo's merge in a job across repos' chain (MR8): read its PR fresh, merge it (`gh pr merge --merge`) only if it is still safe
   * (`repoMergeBlock`), then read the merge commit. Ends with RepoMergeEnded. `repo` null is the primary's. Emitted only by the chain.
   */
  | { type: 'MergeRepo'; repo: string | null }
  /**
   * Nick's Not now on a held restart: the runner gives up restart-self's wait for this job's deploy and lets the queue
   * go. Nothing restarts; Deploy now runs the recipe again.
   */
  | { type: 'EndHold' }
  /**
   * The job ended as handed off: commit any work on its branch (so it is kept), put the branch and commit into
   * handoff.md (writing it from the brief and plan when the agent didn't), then send HandedOff. Removes nothing.
   */
  | { type: 'HandOff' }
  /** Nick carried on past understand's hand-off: remove the agent's handoff.md so the re-run isn't read as a second one. */
  | { type: 'DropHandoff' }
  /** The data card was answered (or refused): remove data-request.md, so the resumed run isn't read as asking again. */
  | { type: 'DropDataRequest' }
  /**
   * The PR merged: follow the trunk onto each of the repo's mirrors (repos.json `mirrors`), as a fast-forward only. Does
   * nothing for a repo with no mirrors. Ends with MirrorFailed for a failed push or a diverged mirror, else nothing.
   */
  | { type: 'MirrorTrunk' }
  /** Nick's Retry on a mirror card: push to that one mirror again (its branch, or its trunk). Ends with MirrorDone or MirrorFailed. */
  | { type: 'RetryMirror'; remote: string; kind: 'push' | 'trunk'; branch?: string }
  /**
   * A single-ticket triage ended with a code fix verdict (`triageCarriesOn`): carry on into a ticket job. The runner finds the repo
   * (exactly one serving the ticket's product is certain: it adds the job and sends TriageHandedOn; anything else sends
   * TriageRepoAsked). Emitted once, by the verdict's own transition, so a restart never repeats it.
   */
  | { type: 'StartFromTriage' }
  | { type: 'Notify'; text: string };

/** What the runner found when a step's session ended. The machine decides whether it is enough. */
export interface StepCheck {
  /**
   * From data-request.md, which the step left to ask for live data: parsed, linted and held to data-guards.json by the
   * runner (`assessDataRequest`), so the machine only decides. Checked before the step's own checks.
   */
  dataRequest?: { ok: DataRequest } | { refused: string[] } | null;
  briefExists?: boolean;
  /** done-when.md: how we'll know it's fixed. The reviewer's only view of the brief. */
  doneWhenExists?: boolean;
  /** Parsed from brief.md. */
  visibleChange?: boolean | null;
  /** From brief.md's `Title:` and `Summary:` lines: the job's short title and one-line summary, if it has none yet. */
  title?: string | null;
  summary?: string | null;
  /** From stop.md: understand found the request doesn't belong in this repo, or Nick told it to stop. */
  stopReason?: string | null;
  /** From found.md: the repo an investigation found the ticket is in, and why it thinks so. */
  foundRepo?: { repo: string; why: string } | null;
  /** A triage's verdict.md, read by `parseVerdict` (src/core/triage.ts): the one verdict, or why it can't be used. Only read for a triage. */
  verdict?: { ok: TriageVerdict } | { error: string } | null;
  /** From finding.md: understand answered the ticket (a non-code ticket). Its `Summary:` line. */
  finding?: { summary: string } | null;
  /** From finding.md's `## Questions for Nick` section (src/core/questions.ts), strict: any other finding gives none, and ends as an answer. */
  questions?: ParsedQuestion[] | null;
  /** From handoff.md: understand says it is too big for ARIADNE. Its `Summary:` and `Limit:` lines. */
  handoff?: { summary: string; limit: string } | null;
  /** From brief.md's `Outcome:` and `Why:` lines; a brief with no Outcome reads as a code change. */
  triage?: Triage | null;
  /**
   * What the work measures, with the limits it is held to, as the runner worked it out: understand's brief `## Files`
   * list, plan's plan.md `## Files` list, or build's and fix's real diff. The machine holds it to the limits itself.
   */
  size?: { measure: SizeMeasure; limits: SizeLimits; /** A multi-repo job: each repo and the whole job measured (`measure` and `limits` are then the whole job's, the primary's limits). */ job?: JobMeasure } | null;
  /** A multi-repo job's build or fix: each repo and its `test` command (null: none, "not run"). Missing for a single-repo job. */
  repoTests?: RepoTests[] | null;
  /**
   * From build and fix: delivery.md, the builder's Done-when report, as `parseDelivery` read it against the branch's real diff
   * (src/core/delivery.ts). Build can't end without one (`{ error }` stops it); a fix that wrote none gives null and the earlier
   * report stands. Missing where the runner didn't look (every check made before delivery accounting).
   */
  delivery?: DeliveryRead | null;
  /** Understand's brief.md has a `## Repos` section that can't be used (an unknown repo name, a loop, ...): why. Present only then (D41, MR6). */
  reposError?: string | null;
  /** A multi-repo job's review or recheck: its findings.md's `## Contract check`, as the app judges it. Missing for a single-repo job. */
  contract?: { present: boolean; problem: string | null } | null;
  /** From plan.md's `Risk:` line: the tier the plan expects. Shown on the plan card and recorded; it decides nothing. */
  proposedRisk?: RiskProposal | null;
  /**
   * From build and fix: the files the branch changes against its base (the runner's `git diff --name-only`, never the
   * agent's word) and the repo's low-risk paths. The machine decides the tier from these alone (src/core/risk.ts).
   */
  risk?: { files: string[]; patterns: string[] } | null;
  planExists?: boolean;
  /** A planning job's plan.md checked against its project: why its phase can't be added, or null when it can. */
  phasePlanError?: string | null;
  /** Whether the worktree differs from the job's base. */
  hasChanges?: boolean;
  /** From a build that ended with no change: its summary.md says it stopped for the size limits (`stoppedForSize`). Present only then. */
  sizeStop?: boolean;
  findingsExists?: boolean;
  /** Parsed from findings.md. */
  openFindings?: number | null;
  /** From review and recheck: findings.md's text, kept on the findings card's wait so the card can list them. */
  findingsText?: string | null;
  /** From open-pr (the new PR) or check-pr (a PR already open from the branch, if any). */
  prUrl?: string | null;
  /** From open-pr on an on-premises TFS: the PR's title and description, for Nick to paste into TFS's create-PR page. */
  prDraft?: PrDraft | null;
  /** From check-pr. */
  branchPushed?: boolean;
  /** From check-pr of a job across repos (D41, MR7): what each EXTRA repo's check found, in merge order. Missing for a single-repo job. */
  repoChecks?: { repo: string; branchPushed: boolean; prUrl: string | null }[];
  /** From a multi-repo job's plan: why the order the owner fixed can't stand (a restart-self repo not last), or null. Missing for a single-repo job. */
  orderProblem?: string | null;
  /** From update: no merge left in progress, the trunk is in HEAD, and nothing is left uncommitted. */
  mergeDone?: boolean;
  /** From update: the app pushed the job's branch once the merge was done. */
  pushed?: boolean;
}

/**
 * `signIn` on a failure: the runner asked the tool behind it, and it said it is signed out (or isn't installed). The
 * job stops with the hold beside its stop, and carries on by itself once the tool says it is signed in (SignedIn).
 */
export type StepOutcome =
  | { kind: 'finished'; check: StepCheck }
  | { kind: 'question'; text: string }
  | { kind: 'failed'; reason: string; signIn?: SignInHold };

export type JobEvent =
  | { type: 'SlotGranted' }
  | { type: 'SessionStarted'; step: StepName; sessionId: string }
  /**
   * `friction`: the step's friction.md, read as it ended (whatever the outcome), kept on the job. `model`: the model the
   * run was started with; a run that stops the job is recorded with it in `stepFailures`.
   */
  | { type: 'StepEnded'; step: StepName; outcome: StepOutcome; friction?: string | null; model?: string }
  /** Nick's Retry on Opus on a step stopped after two failures on another model: it runs again on Opus, high. */
  | { type: 'RetryOnOpus' }
  /** The size card's Hand off (the default): the job ends as handed off, its branch kept. */
  /**
   * The runner's, never the window's: a budget limit was reached as a run was about to start (runner `runStep`), so that run
   * is held, not started. `held` is the run itself, kept so Continue can start it unchanged. No `stepFailures` entry: a pause
   * is no failure of the step.
   */
  | { type: 'BudgetHit'; limit: LimitKey; spent: number; max: number; raiseBy: number; handoff: string; held: HeldRun }
  /** Nick's: raises the limit that paused the job by the stated amount and starts the held run (the same session, if it resumes). */
  | { type: 'BudgetContinue' }
  /** Nick's: ends the job at its budget, as Cancel does. The record stays and its worktrees go through safe-remove. */
  | { type: 'BudgetStop' }
  | { type: 'SizeHandOff' }
  /** The size card's Carry on anyway: recorded on the job (`by`: who, as the app knows them), those limits lifted. */
  | { type: 'SizeCarryOn'; by: string }
  /**
   * Accept as complete, on a Partial job (src/core/delivery.ts): Nick takes what was delivered as the whole. Recorded on the job
   * with who and the PR, and its project dependants are released. `by` is the app's, never taken from the window.
   */
  | { type: 'PartialAccepted'; by: string }
  /** Add follow-up, on a Partial job: the window sends only this press; `Projects.addFollowUp` makes the item and sends `FollowUpAdded`. */
  | { type: 'AddFollowUp' }
  /**
   * The runner's, never the window's: Add follow-up made the planned item `id` for what a Partial job left undone (the item
   * depends on the job). Recorded on the job as Nick's decision, which releases its dependants; refused when the job is not
   * Partial or was already decided, so a second press can't make a second item.
   */
  | { type: 'FollowUpAdded'; by: string; id: string }
  /**
   * "I ran this" on a data card: `result` is what the engineer pasted, `by` who (as the app knows them: never taken from
   * the window). A paste with a connection string, password or token is refused and the wait stays.
   */
  | { type: 'DataRan'; result: string; by: string }
  /** The app committed the work and wrote handoff.md: where the branch and its commit are. Null: no work on the branch. */
  | { type: 'HandedOff'; branch: { name: string; sha: string | null } | null }
  /** Nick marks the job hard (build and fix on Opus, high), or not. Only while no step runs. */
  | { type: 'SetHard'; hard: boolean }
  | { type: 'ApprovalRequested'; approval: PendingApproval }
  | { type: 'ApprovalAnswered'; id: string; allow: boolean }
  | { type: 'QuestionAnswered'; answer: string }
  /**
   * Nick's answer to the first open question of a finding that asks him (the `finding-questions` wait): `take` the step's
   * recommendation as it stands, or `answer` in his own words (`text`). `by` is the app's, never the window's. The last
   * answer ends the job answered and approved. Only from the card: nothing a step writes can send it.
   */
  | { type: 'FindingQuestionAnswered'; choice: 'take' | 'answer'; text?: string; by: string }
  /** Nick's Not now on that card: the job ends as an ordinary answer with its questions kept; Ask me these brings it back. */
  | { type: 'FindingQuestionsLater' }
  /** The job screen's Ask me these. The window sends only this marker; the runner reads finding.md and sends `QuestionsRaised`. */
  | { type: 'AskQuestions' }
  /** The runner's, never the window's (not in `ANSWERS`): the questions its read of an answered job's finding.md found. */
  | { type: 'QuestionsRaised'; questions: ParsedQuestion[] }
  | { type: 'PlanApproved' }
  | { type: 'PlanRejected'; feedback: string }
  | { type: 'OpenPrApproved' }
  | { type: 'FindingsDecision'; choice: 'fix-again' | 'open-pr-anyway' }
  | { type: 'PrFoundDecision'; choice: 'carry-on' | 'start-again' }
  /**
   * The PR is merged: seen by the PR watch (with the merge commit), or marked by Nick (It is merged, `ctl merged`),
   * when the sha is read from the PR before deploying.
   */
  | { type: 'PrMerged'; sha?: string; /** A job across repos (MR8): the extra repo that merged; missing is the primary's. */ repo?: string | null }
  /**
   * What the repo's settings say to do after the merge (the runner sends nothing for `off`): ask first (`card`), deploy
   * at once (`auto`), or nothing, as the repo has no recipe (`none`). `error`: the settings or the merge commit couldn't
   * be read, so the deploy fails with why and waits on Nick.
   */
  | { type: 'DeployPlanned'; mode: 'auto' | 'card' | 'none'; repo: string; sha: string | null; restart: boolean; lines: string[]; error?: string; byRelease?: boolean; /** A job across repos' repo with deploy after merge off: state none, said as off. */ off?: boolean; /** The extra repo this is for (MR8); missing is the primary's. Every deploy event of a job across repos may carry it. */ extra?: string | null }
  /**
   * The runner looked at the checkout while the card asks and found what would stop the deploy's first step (local
   * changes, or commits origin lacks). It shows on the card; nothing else changes, and Deploy now still runs. `null`:
   * the runner looked again and the checkout is clear now, so the warning goes.
   */
  | { type: 'DeployChecked'; warning: string | null; extra?: string | null }
  /**
   * The runner's re-check found the checkout clear on a deploy that failed because it wasn't (`checkoutBlocked`): the
   * card turns back into the plain question, so Deploy now is one press and nothing is read first.
   */
  | { type: 'DeployUnblocked'; extra?: string | null }
  /**
   * Nick's answer to the deploy card. Yes from a failed deploy is Retry, and from Not now is Deploy now. Not now on a
   * held restart (restart-self waiting for running steps) ends the hold: nothing restarts.
   */
  | { type: 'DeployAnswered'; choice: 'yes' | 'not-now'; force?: boolean; extra?: string | null }
  /**
   * The recipe's steps so far, from the runner, how many steps restart-self is waiting on (0 once none is: restarting),
   * and the current attempt's log once it is made.
   */
  | { type: 'DeployProgress'; steps: DeployStepRecord[]; waitingFor: number | null; sha: string | null; log: string | null; extra?: string | null }
  /** `alreadyRunning`: restart-self found ARIADNE already runs the commit (or a later one), so it didn't restart. */
  | {
      type: 'DeployEnded';
      ok: boolean;
      steps: DeployStepRecord[];
      sha: string | null;
      log: string | null;
      error: string | null;
      alreadyRunning?: boolean;
      /** The failed deployedSha check's diagnosis (the runner read the host): shown on the failed card. */
      diagnosis?: LiveDiagnosis;
      /** The failure was ff-trunk's refusal of the checkout (commits, changes or branch), which the runner re-checks. */
      checkoutBlocked?: boolean;
      extra?: string | null;
    }
  /**
   * Nick's Realign, pressed on a failed deploy whose diagnosis is same-content with nothing refusing it. `to` is the
   * commit the card showed: a click on a card that has since changed is refused.
   */
  | { type: 'DeployRealign'; to: string; extra?: string | null }
  /**
   * The runner's, never the window's (not in `ANSWERS`): what the Realign did. ok runs the deploy again from its first
   * step (so the deployedSha check is made again); not ok fails the deploy with why, the diagnosis kept.
   */
  | { type: 'DeployRealigned'; ok: boolean; host: string; to: string; commands: string[]; result: string; extra?: string | null }
  /**
   * Restart now: ARIADNE is about to restart while this job's step runs. The step stops as any stop does (its session
   * and worktree kept), and the job waits for Resume. Never while the PR is being opened.
   */
  | { type: 'StoppedForRestart' }
  /**
   * What the host said about whether the PR can merge, and the files that conflict. Only at the PR with no step on it.
   * `pr` and `checks` (GitHub): the PR's state and its required checks, read with it; `checks` null when unreadable.
   */
  | { type: 'PrMergeRead'; state: PrMerge['state']; files: string[]; pr?: PrState; checks?: PrChecks | null; repo?: string | null }
  /**
   * The runner's, never the window's: one repo's PR of a job across repos was opened (D41, MR7), recorded the moment it is, so a
   * failure on the next repo's loses none. `repo` null is the primary's. Only while open-pr is running.
   */
  | { type: 'RepoPrOpened'; repo: string | null; prUrl: string; prDraft?: PrDraft | null }
  /** Nick's Merge (the window's, after one confirmation, or `ctl merge`). Read fresh first (Runner.mergeNow). */
  | { type: 'MergePr' }
  /**
   * Nick arms Merge when checks pass (`on`), or cancels it. For a job across repos (MR8) the runner adds `chain` (the primary's name and the
   * merge order, from repos.json and the stored `after` chain): every repo is armed and merges in order as each passes.
   */
  | { type: 'MergeWhenReady'; on: boolean; chain?: { primary: string; order: string[] } }
  /**
   * Nick's Merge all (MR8), after one confirmation: the runner reads every PR fresh and adds `primary` and `order`. Refused naming the first repo
   * that can't merge, before anything does. From a stopped chain it is Retry from the repo it stopped at.
   */
  | { type: 'MergeAll'; primary: string; order: string[] }
  /** The runner's, never the window's: one repo's `gh pr merge` in the chain ended: merged (with its merge commit when it could be read), or not, with why. */
  | { type: 'RepoMergeEnded'; repo: string | null; ok: boolean; sha?: string; error?: string }
  /** The app's `gh pr merge` ended: merged (with the merge commit, when it could be read), or not, with gh's reason. */
  | { type: 'MergeEnded'; ok: boolean; sha?: string; error?: string }
  /** Nick pressed Bring up to date on a PR that conflicts with its trunk. */
  | { type: 'BringUpToDate'; repo?: string | null }
  /** Nick leaves a Bring up to date that asked or stopped: its merge is undone in the worktree, and nothing is pushed. */
  | { type: 'LeaveUpdate' }
  /** Nick carried an investigated ticket on as a new job in the repo it found. The investigation ends. */
  | { type: 'InvestigationHandedOn'; jobId: string; repoName: string }
  /**
   * The runner's, never the window's (not in `ANSWERS`): the triage's code fix isn't certain of its repo, so one card asks which.
   * Refused unless the triage still carries on, and while a card is already up.
   */
  | { type: 'TriageRepoAsked'; candidates: string[]; why: string }
  /** The runner's (the window's Start there goes through it too; not in `ANSWERS`): the triage's code fix became ticket job `jobId` in `repoName`. Once only. */
  | { type: 'TriageHandedOn'; jobId: string; repoName: string }
  /** Nick's Not now on the which-repo card: the card goes and nothing starts. */
  | { type: 'TriageRepoLater' }
  /**
   * The runner's, never the window's (not in `ANSWERS`, so nothing but the run's review list, and only once no run is going, can
   * send it): Nick approved a bulk run's triage verdict, with his own next step (and verdict word) in `correction`. It drafts the
   * verdict's Jira card, which he then approves on its own: approving here writes nothing.
   */
  | { type: 'TriageVerdictApproved'; by: string; correction?: { verdict?: Verdict; nextStep: string } }
  | { type: 'BaseChanged'; branch: string }
  | { type: 'Resume' }
  /** Nick ends the job from its card or `ctl cancel`. */
  | { type: 'Cancel' }
  /** Nick clears a done job from the board. `anyway`: he has answered "its PR is still open: clear anyway?" with yes. */
  | { type: 'Clear'; anyway?: boolean }
  /** The runner clears a done job that has been in Done more than 7 days. Never one with an open PR. */
  | { type: 'AutoClear' }
  | { type: 'AppRestarted' }
  /** The app restarted, and the job's repo asks before anything carries on (repos.json `askOnStartup`). */
  | { type: 'Interrupted' }
  | { type: 'JiraWritesProposed'; moment: JiraMoment; writes: DraftWrite[] }
  /** `signIn`: twg, asked after the failure, said it is signed out (or isn't installed). */
  | { type: 'JiraReadFailed'; moment: JiraMoment; reason: string; signIn?: SignInHold }
  /** Nick approves the next write, with the note as he edited it. Approving a failed write tries it again. */
  | { type: 'JiraWriteApproved'; id: string; value?: string }
  | { type: 'JiraWriteSkipped'; id: string }
  /** Nick's follow-up on the next note or comment: `text` is what the box holds now, `instruction` what to change. */
  | { type: 'JiraWriteRevise'; id: string; text: string; instruction: string }
  /** The app's, never the window's (it isn't in `ANSWERS`): the revision's text, or why it failed. Only while revising. */
  | { type: 'JiraWriteRevised'; id: string; ok: true; text: string }
  | { type: 'JiraWriteRevised'; id: string; ok: false; reason: string }
  /** `signIn` on a failure: twg, asked after it, said it is signed out (or isn't installed). */
  | { type: 'JiraWriteEnded'; id: string; ok: boolean; result: string; signIn?: SignInHold }
  /**
   * The tool a job is held on says it is signed in again (Setup's check, or the Sign in tab's watch). A stopped step
   * carries on as Resume does, and a failed Jira read is read again. A failed Jira write goes back to its card: Jira is
   * never written without an approval in that job.
   */
  | { type: 'SignedIn'; tool: SignInTool }
  /** Nick's answer to a new repo's card: Yes makes the remote and pushes; No keeps the local repo and ends the job. */
  | { type: 'CreateRemoteAnswered'; yes: boolean }
  /** The app made the new repo's remote and pushed (ok), or couldn't (the card stays, with why). */
  | { type: 'RemoteCreated'; ok: boolean; error?: string }
  /** The app added an approved phase to the project's file (ok), or couldn't (the gate stays, with why). */
  | { type: 'PhaseAdded'; ok: boolean; error?: string }
  /** The runner's, never the window's: a mirror push failed, or its trunk has diverged. Adds or replaces the issue by remote and kind. */
  | { type: 'MirrorFailed'; issue: MirrorIssue }
  /** The runner's: a retry reached the mirror. Takes off its issue (`kind` missing: every issue of that remote). */
  | { type: 'MirrorDone'; remote: string; kind?: MirrorIssue['kind'] }
  /** Nick's Retry on a mirror's card (`kind` missing: every issue of that remote that can be retried). Never for a diverged trunk. */
  | { type: 'MirrorRetry'; remote: string; kind?: MirrorIssue['kind'] }
  /** Nick takes a mirror's card away without pushing (`kind` missing: every issue of that remote). */
  | { type: 'MirrorDismiss'; remote: string; kind?: MirrorIssue['kind'] };

export interface Transition {
  job: Job;
  effects: Effect[];
  /** Set when the event does not apply to the job as it stands; the job is then unchanged. */
  rejected: string | null;
}

/** The deploy events: in a job across repos each is about one repo's deploy, named by `extra` (missing: the primary's). */
const DEPLOY_EVENTS = new Set<JobEvent['type']>(['DeployPlanned', 'DeployChecked', 'DeployUnblocked', 'DeployAnswered', 'DeployProgress', 'DeployEnded', 'DeployRealign', 'DeployRealigned']);

export function transition(job: Job, event: JobEvent, at: string): Transition {
  // A single-repo job takes none of this: its deploy events run as they always did.
  if (DEPLOY_EVENTS.has(event.type) && extrasOf(job).length > 0) return repoDeploy(job, event as JobEvent & { extra?: string | null }, at);
  return step(job, event, at);
}

function step(job: Job, event: JobEvent, at: string): Transition {
  switch (event.type) {
    case 'SlotGranted':
      if (job.stage !== 'queued' || job.running || job.stopped || job.waiting) return reject(job, 'job is not waiting for a slot');
      // Investigating isn't claiming the ticket: its Jira writes come with the job that does the work.
      if (job.kind === 'investigate' || job.kind === 'triage') return runStep(job, 'understand', { mode: 'new' }, null, at);
      // Planning has no ticket, repo or PR: its one step, then its gate.
      if (job.kind === 'plan-phase') return runStep(job, 'plan-phase', { mode: 'new' }, null, at);
      return withJira(runStep(job, 'understand', { mode: 'new' }, null, at), 'claim');

    case 'SessionStarted': {
      if (!job.running || job.step !== event.step) return reject(job, `no ${event.step} step is running`);
      const sessions = { ...job.sessions };
      if (event.step === 'understand' || event.step === 'plan' || event.step === 'plan-phase') sessions.author = event.sessionId;
      // Fix's session is its own: the build's id stays on the job, and nothing resumes it for a fix.
      if (event.step === 'build') sessions.builder = event.sessionId;
      return ok({ ...job, stepSessionId: event.sessionId, sessions });
    }

    case 'StepEnded': {
      if (!job.running || job.step !== event.step) return reject(job, `no ${event.step} step is running`);
      const ended = stepEnded(
        { ...job, running: false, approvals: [], ...(event.friction ? { friction: [...frictionNotesOf(job), { step: event.step, note: event.friction }] } : {}) },
        event.step,
        event.outcome,
        at,
      );
      // A run that stopped the job is a failure of its step on its model (Retry on Opus counts them); a sign-in hold isn't.
      const failed = ended.job.stopped !== null && !(event.outcome.kind === 'failed' && event.outcome.signIn);
      if (!failed || event.model === undefined || !isModelStep(event.step)) return ended;
      return { ...ended, job: { ...ended.job, stepFailures: [...(ended.job.stepFailures ?? []), { step: event.step, model: event.model }] } };
    }

    case 'RetryOnOpus': {
      if (!retryOnOpusOffered(job) || !isModelStep(job.step)) return reject(job, 'Retry on Opus is offered only after a step has failed twice on another model');
      // From now on this step runs on Opus, high, on this job; it carries on as Resume does, in its own session.
      const onOpus: Job = { ...job, opusSteps: [...(job.opusSteps ?? []), job.step] };
      const resumed = transition(onOpus, { type: 'Resume' }, at);
      return resumed.rejected === null ? { ...resumed, effects: [notify(job, `retrying ${job.step} on Opus`), ...resumed.effects] } : resumed;
    }

    case 'SetHard': {
      if (job.stage === 'done') return reject(job, 'the job has already ended');
      if (job.running) return reject(job, `${job.step ?? 'a step'} is running: set it once this step ends`);
      if (isPlainKind(job)) return reject(job, `a ${job.kind} job has no build or fix`);
      if ((job.hard ?? false) === event.hard) return ok(job);
      return ok({ ...job, hard: event.hard }, [notify(job, event.hard ? 'marked hard: build and fix run on Opus, high' : 'no longer hard: build and fix run as Options says')]);
    }

    case 'BudgetHit': {
      if (!job.running || job.step === null || job.step !== event.held.step || !isClaudeStep(job.step)) return reject(job, 'no step is about to start');
      const hits = { ...(job.budgetHits ?? {}) };
      hits[event.limit] = (hits[event.limit] ?? 0) + 1;
      const waiting: Wait = { kind: 'budget', limit: event.limit, spent: event.spent, max: event.max, raiseBy: event.raiseBy, handoff: event.handoff, held: event.held };
      // Nothing ran, so nothing is lost: the held run waits on the card, and the session (if it resumes) is kept as it was.
      return ok({ ...job, running: false, approvals: [], waiting, stopped: null, budgetHits: hits }, [notify(job, `paused at its budget: ${budgetLine(event)}`)]);
    }

    case 'BudgetContinue': {
      const w = job.waiting;
      if (w?.kind !== 'budget') return reject(job, 'no budget limit is waiting');
      const extra = { ...(job.budgetExtra ?? {}), [w.limit]: (job.budgetExtra?.[w.limit] ?? 0) + w.raiseBy };
      const t = runStep({ ...job, waiting: null, budgetExtra: extra }, w.held.step as ClaudeStep, w.held.session, w.held.message, at);
      if (t.rejected !== null) return t;
      return { ...t, effects: [notify(job, `carried on past its budget: ${LIMIT_NAME[w.limit]} raised by ${limitWords(w.limit, w.raiseBy)}`), ...t.effects] };
    }

    case 'BudgetStop': {
      const w = job.waiting;
      if (w?.kind !== 'budget') return reject(job, 'no budget limit is waiting');
      return close(job, `stopped at its budget: ${budgetLine(w)}`, at);
    }

    case 'SizeHandOff': {
      const w = job.waiting;
      if (w?.kind !== 'size-limit') return reject(job, 'no size limit is waiting');
      // The only way a job ends handed off. After understand the agent's own summary and limit are the record.
      if (w.reason && w.breaches.length === 0) return handOff(job, w.reason.summary, w.reason.limit, at);
      const why = sizeWhyLine(w.breaches, w.estimated === true, w.reason);
      return handOff(job, `Over the size limit after ${w.after}: ${why}`, why, at);
    }

    case 'SizeCarryOn': {
      const w = job.waiting;
      if (w?.kind !== 'size-limit') return reject(job, 'no size limit is waiting');
      return carryOn(job, w, event.by.trim() || 'you', at);
    }

    case 'PartialAccepted':
    case 'FollowUpAdded': {
      const d = job.delivery ?? null;
      if (d === null || !isPartial(d)) return reject(job, 'the job is not Partial: nothing to decide');
      if (isDecided(d)) return reject(job, 'a decision on this Partial job was already made');
      if (!partialHeld(job)) return reject(job, 'the job is not at its PR or merged, so there is nothing to decide yet');
      const by = event.by.trim() || 'you';
      const decision: DeliveryDecision =
        event.type === 'PartialAccepted'
          ? { kind: 'accepted', by, at, prUrl: job.prUrl }
          : { kind: 'follow-up', by, at, prUrl: job.prUrl, followUp: event.id };
      const said = event.type === 'PartialAccepted' ? `accepted as complete by ${by}` : `follow-up ${event.id} added by ${by}`;
      return ok({ ...job, delivery: { ...d, decision } }, [notify(job, `${said}: ${unmetOf(d).length} unmet ${unmetOf(d).length === 1 ? 'item' : 'items'} left out`)]);
    }

    case 'DataRan': {
      const w = job.waiting;
      if (w?.kind !== 'data-request') return reject(job, 'no data request is waiting');
      if (!isClaudeStep(job.step)) return reject(job, 'no step is waiting for the data');
      const checked = checkResult(event.result);
      // A refused paste records nothing and sends nothing: the wait stays, with the reason on its card.
      if ('refused' in checked) return ok({ ...job, waiting: { ...w, refused: checked.refused } });
      const by = event.by.trim() || 'you';
      const run: DataRun = { at, by, ticketKey: job.ticketKey ?? null, kind: w.request, database: w.database, lines: checked.lines, masked: checked.masked, cut: checked.cut.length > 0 };
      const answered: Job = { ...job, dataRuns: [...(job.dataRuns ?? []), run] };
      // The same step carries on in its own session, told the result is live data. The request file goes first.
      const t = runStep(answered, job.step, resumeOrNew(job.stepSessionId), dataMessage(checked), at);
      if (t.rejected !== null) return t;
      return { ...t, effects: [notify(job, `${dataWaitLine(w)}: ran by ${by}`), { type: 'DropDataRequest' }, ...t.effects] };
    }

    case 'HandedOff': {
      if (job.outcome?.kind !== 'handoff') return reject(job, 'the job was not handed off');
      return ok({ ...job, outcome: { ...job.outcome, branch: event.branch } });
    }

    case 'ApprovalRequested': {
      if (!job.running) return reject(job, 'no step is running');
      if (job.approvals.some((a) => a.id === event.approval.id)) return ok(job);
      return ok({ ...job, approvals: [...job.approvals, event.approval] }, [
        notify(job, `wants approval: ${event.approval.summary}`),
      ]);
    }

    case 'ApprovalAnswered': {
      if (!job.approvals.some((a) => a.id === event.id)) return reject(job, `no approval ${event.id} is pending`);
      return ok({ ...job, approvals: job.approvals.filter((a) => a.id !== event.id) }, [
        { type: 'AnswerApproval', id: event.id, allow: event.allow },
      ]);
    }

    case 'QuestionAnswered':
      if (job.waiting?.kind !== 'question') return reject(job, 'no question is waiting');
      if (job.stage === 'queued' && job.step === null && !job.running) {
        // A planned job's questions, asked before anything runs: the answer goes into its request, which every step
        // and the reviewer see, and the job queues as any other. The scheduler starts it.
        if (!event.answer.trim()) return reject(job, 'the answer is empty');
        const request = `${job.request.trimEnd()}\n\n${ANSWERS_LEAD}\n${event.answer.trim()}`;
        return ok({ ...job, request, waiting: null }, [notify(job, 'answered: it starts when a slot is free')]);
      }
      if (!isClaudeStep(job.step)) return reject(job, 'no question is waiting');
      return runStep(job, job.step, resumeOrNew(job.stepSessionId), event.answer, at);

    case 'FindingQuestionAnswered': {
      const w = job.waiting;
      if (w?.kind !== 'finding-questions') return reject(job, 'no question of a finding is waiting');
      const list = job.questions ?? [];
      const at_ = firstOpen(list);
      const q = list[at_];
      if (q === undefined) return reject(job, 'every question already has an answer');
      let text: string;
      if (event.choice === 'take') {
        if (q.recommended === null) return reject(job, 'this question has no recommended answer to take: answer it in your own words');
        text = q.recommended;
      } else {
        text = (event.text ?? '').trim().slice(0, ANSWER_MAX);
        if (text === '') return reject(job, 'the answer is empty');
      }
      // `by` is the app's (the confirmed account's name, else "you"), never what the window or a session says.
      const answer: FindingAnswer = { text, taken: event.choice === 'take', by: event.by.trim() || 'you', at };
      const questions = list.map((x, i) => (i === at_ ? { ...x, answer } : x));
      const next: Job = { ...job, questions };
      return firstOpen(questions) === -1 ? approvedAnswer(next, w.summary, at) : ok(next);
    }

    case 'FindingQuestionsLater': {
      // Not now: the job ends as an ordinary answer (never approved), its questions and answers so far kept, and no card in his way.
      // Ask me these on the job screen brings the card back at the first open question.
      const w = job.waiting;
      if (w?.kind !== 'finding-questions') return reject(job, 'no question of a finding is waiting');
      return answered(job, w.summary, at);
    }

    case 'AddFollowUp':
      // The window's button only: the app makes the planned item first, then records it with FollowUpAdded.
      return reject(job, 'Add follow-up goes through the app, which adds the planned item first');

    case 'AskQuestions':
      // The window's button only: Runner.askQuestions reads finding.md and sends QuestionsRaised. The window never supplies a question.
      return reject(job, 'Ask me these goes through the app, which reads the finding first');

    case 'QuestionsRaised': {
      const outcome = job.outcome;
      if (job.stage !== 'done' || outcome?.kind !== 'answer' || isApprovedAnswer(job) || job.closed !== null || job.cleared !== null || job.running) {
        return reject(job, 'only an answer that was not approved, and is still on the board, can ask its questions again');
      }
      if (event.questions.length === 0) return reject(job, 'its finding lists no questions for you');
      // A question already answered (by text) keeps its answer, so nothing Nick decided is asked twice.
      const questions = carryAnswers(event.questions, job.questions ?? []);
      if (firstOpen(questions) === -1) return reject(job, 'every question already has an answer');
      return askQuestions(job, outcome.summary, questions, at);
    }

    case 'PlanApproved': {
      const w = job.waiting;
      if (w?.kind === 'approve-phase') {
        if (w.state === 'adding') return reject(job, 'the phase is already being added');
        return ok({ ...job, waiting: { ...w, state: 'adding', error: null } }, [{ type: 'AddPhase' }]);
      }
      if (w?.kind !== 'approve-plan') return reject(job, 'no plan is waiting for approval');
      return startBuild(job, at);
    }

    case 'PlanRejected': {
      const w = job.waiting;
      if (w?.kind === 'approve-phase') {
        if (w.state === 'adding') return reject(job, 'the phase is being added: send it back once that ends');
        if (!event.feedback.trim()) return reject(job, 'say what to change: the note goes to the planning step');
        return runStep(job, 'plan-phase', resumeOrNew(job.sessions.author), event.feedback, at);
      }
      if (w?.kind !== 'approve-plan') return reject(job, 'no plan is waiting for approval');
      return runStep(bumped(job, 'sendBacks'), 'plan', resumeOrNew(job.sessions.author), event.feedback, at);
    }

    case 'PhaseAdded': {
      const w = job.waiting;
      if (w?.kind !== 'approve-phase' || w.state !== 'adding') return reject(job, 'no phase is being added');
      const project = job.planning?.project ?? 'the project';
      if (event.ok) {
        // Done, not closed: the planning job did what it was for.
        return ok({ ...moveStage(job, 'done', at), step: null, running: false, waiting: null }, [notify(job, `the phase is added to ${project}`)]);
      }
      const error = event.error ?? 'it failed, with no reason given';
      return ok({ ...job, waiting: { ...w, state: 'failed', error } }, [notify(job, `couldn't add the phase to ${project}: ${error}`)]);
    }

    case 'OpenPrApproved':
      if (job.waiting?.kind !== 'open-pr') return reject(job, 'no PR is waiting to be opened');
      return startOpenPr(job, true, at);

    case 'FindingsDecision':
      if (job.waiting?.kind !== 'findings-remain') return reject(job, 'no findings are waiting on a decision');
      if (event.choice === 'open-pr-anyway') {
        return startOpenPr({ ...job, acceptedOpenFindings: job.waiting.openFindings }, true, at);
      }
      // Fix again starts fresh too, briefed the same way. Nick sending the work back is counted in the tier's record.
      return runStep(bumped(job, 'sendBacks'), 'fix', { mode: 'new' }, FIX_MESSAGE, at);

    case 'PrFoundDecision': {
      if (job.waiting?.kind !== 'pr-found') return reject(job, 'no earlier PR attempt is waiting on a decision');
      const found = job.waiting;
      if (event.choice === 'start-again') return startOpenPr(job, true, at);
      // A job across repos: carry on with the PRs found only when there is one for every repo; else the app opens the missing ones
      // (it keeps any it has already recorded, and looks for an open one before it makes a new one: Runner.openRepoPrs).
      if (found.repos !== undefined && found.repos.length > 0) {
        if (found.prUrl === null || found.repos.some((r) => r.prUrl === null)) return startOpenPr(job, false, at);
        let next: Job = { ...moveStage(job, 'pr', at), step: null, waiting: null, prUrl: found.prUrl, prOpenedAt: at };
        for (const r of found.repos) next = withExtraPr(next, r.repo, { url: r.prUrl, openedAt: at });
        return withJira(ok(next, [notify(job, `carrying on with the PRs already open: ${[found.prUrl, ...found.repos.map((r) => r.prUrl)].join(', ')}`)]), 'pr');
      }
      if (found.prUrl !== null) {
        return withJira(
          ok({ ...moveStage(job, 'pr', at), step: null, waiting: null, prUrl: found.prUrl, prOpenedAt: at }, [
            notify(job, `carrying on with the PR already open: ${found.prUrl}`),
          ]),
          'pr',
        );
      }
      return startOpenPr(job, false, at);
    }

    case 'BaseChanged': {
      const before = job.stage === 'queued' || ((job.stage === 'understanding' || job.stage === 'plan') && !job.running);
      if (!before) return reject(job, 'the base can only change before the build starts, while no step is running');
      if (job.waiting?.kind === 'create-remote') return reject(job, 'a new repo has only main until its remote is made');
      if (job.kind === 'plan-phase') return reject(job, 'a planning job has no repo, so no base');
      if (event.branch === job.baseBranch) return ok(job);
      const next = { ...job, baseBranch: event.branch };
      const effects: Effect[] = [notify(job, `base branch is now ${event.branch}`)];
      if (job.stage !== 'queued') effects.unshift({ type: 'MoveBase', branch: event.branch });
      return ok(next, effects);
    }

    case 'PrMerged': {
      // A job across repos marks one repo's PR merged at a time (MR8); the job is done once the last is merged and deployed.
      if (extrasOf(job).length > 0) return prMergedRepo(job, event, at);
      if (!hasOpenPr(job)) return reject(job, 'no PR is open');
      // The sha goes into git and the recipe's commands: nothing but a sha is taken.
      if (event.sha !== undefined && !isSha(event.sha)) return reject(job, `${event.sha} is not a commit sha`);
      if (job.step !== null) return reject(job, `${job.step} is on the job: wait for it to end`);
      // Marked by hand (no sha), a PR that conflicts by the last read is refused. Seen merged by the PR watch, GitHub
      // has merged it, so an older conflict read doesn't hold it back.
      if (event.sha === undefined && job.prMerge?.state === 'conflicts') return reject(job, conflictRefusal(job));
      // While the app's own merge is going, the PR watch may see it land first: it is the same merge, taken once.
      return merged(job, event.sha ?? null, at);
    }

    case 'MergePr': {
      // Nick's Merge. The same rule as the button, on the reading just made (Runner.mergeNow reads first).
      const refusal = mergeBlock(job);
      if (refusal !== null) return reject(job, refusal);
      return startMerging(job, 'merging the PR', at);
    }

    case 'MergeWhenReady': {
      if (extrasOf(job).length > 0) return mergeWhenReadyChain(job, event, at);
      const armed = (job.mergeWhenReady ?? null) !== null;
      if (!event.on) {
        if (!armed) return reject(job, 'Merge when checks pass is not on');
        return ok({ ...job, mergeWhenReady: null }, [notify(job, 'Merge when checks pass cancelled: nothing will merge by itself')]);
      }
      if (armed) return ok(job);
      // The checks passed between the reading Nick saw and his Yes: what he asked for is a merge, so it merges now.
      if (mergeBlock(job) === null) return startMerging(job, 'the checks have passed: merging the PR', at);
      if (!checksPending(job)) return reject(job, mergeBlock(job) ?? 'nothing is running to wait for');
      return ok({ ...job, mergeWhenReady: { at }, mergeError: null }, [notify(job, 'merges by itself once its required checks pass')]);
    }

    case 'MergeAll': {
      if (extrasOf(job).length === 0) return reject(job, 'only a job across repos merges all its PRs');
      const bad = chainNamesProblem(job, event.primary, event.order);
      if (bad !== null) return reject(job, bad);
      if (job.stage !== 'pr' || job.cleared !== null) return reject(job, 'the job is not at its PRs');
      if (job.step !== null || job.running) return reject(job, `${job.step ?? 'a step'} is on the job: wait for it to end`);
      const going = job.chain ?? null;
      if (going !== null && going.stopped === null) return reject(job, 'the PRs are already merging in order');
      if (anyMerging(job)) return reject(job, 'a PR is being merged: wait for it to end');
      // The preflight: every PR not yet merged must be mergeable, or nothing merges and the first that isn't is named.
      const refusal = mergeAllBlock(job, event.primary, event.order);
      if (refusal !== null) return reject(job, refusal);
      return advanceChain({ ...job, chain: { at, primary: event.primary, order: event.order, armed: false, stopped: null } }, at);
    }

    case 'RepoMergeEnded': {
      const slot = event.repo;
      if (extrasOf(job).length === 0 || (slot !== null && extraNamed(job, slot) === null)) return reject(job, 'no such repo to merge');
      if (prOf(job, slot).merging === null) return reject(job, 'no merge is going');
      if (event.sha !== undefined && !isSha(event.sha)) return reject(job, `${event.sha} is not a commit sha`);
      if (event.ok) return repoMergedDone(job, slot, event.sha ?? null, at);
      const error = event.error ?? 'it failed, with no reason given';
      const failed = withRepoPr(job, slot, { merging: null, mergeError: error });
      const name = nameOfSlot(job.chain?.primary ?? 'the primary repo', slot);
      return stopChain(failed, name, error, at);
    }

    case 'MergeEnded': {
      if ((job.merging ?? null) === null) return reject(job, 'no merge is going');
      if (event.sha !== undefined && !isSha(event.sha)) return reject(job, `${event.sha} is not a commit sha`);
      if (event.ok) return merged(job, event.sha ?? null, at);
      const error = event.error ?? 'it failed, with no reason given';
      return ok({ ...job, merging: null, mergeError: error }, [notify(job, `${MERGE_FAILED}: ${error}`)]);
    }

    case 'DeployPlanned': {
      if (job.stage !== 'done' || job.closed !== null || (job.deploy ?? null) !== null) return reject(job, 'no merged job is waiting for its deploy to be planned');
      if (job.cleared !== null) return reject(job, 'the job was cleared before its deploy was planned: nothing deployed');
      if (event.sha !== null && !isSha(event.sha)) return reject(job, `${event.sha} is not a commit sha`);
      const base: Deploy = {
        sha: event.sha,
        repo: event.repo,
        restart: event.restart,
        state: 'asking',
        steps: event.lines.map((line) => ({ line, state: 'pending', output: null })),
        log: null,
        error: null,
        waitingFor: null,
      };
      if (event.error !== undefined) {
        const failed: Deploy = { ...base, state: 'failed', error: event.error };
        return ok({ ...job, deploy: failed }, [notify(job, `deploy failed before it started: ${event.error}`)]);
      }
      if (event.off === true) return ok({ ...job, deploy: { ...base, state: 'none', steps: [] } }, [notify(job, `deploy after merge is off for ${event.repo}: nothing deployed`)]);
      if (event.mode === 'none') {
        const byRelease = event.byRelease === true;
        return ok({ ...job, deploy: { ...base, state: 'none', steps: [], ...(byRelease ? { byRelease } : {}) } }, [notify(job, byRelease ? SHIPS_IN_NEXT_RELEASE : noRecipe(event.repo))]);
      }
      if (event.mode === 'card') {
        const asking: Deploy = { ...base, state: 'asking' };
        return ok({ ...job, deploy: asking }, [notify(job, `waits on you: ${deployQuestion(asking)}`)]);
      }
      return startDeploy(job, base);
    }

    case 'DeployChecked': {
      const d = job.deploy ?? null;
      if (d === null || (d.state !== 'asking' && d.state !== 'not-now') || job.cleared !== null) return reject(job, 'no deploy is waiting for a check');
      if (event.warning === null) {
        if ((d.warning ?? null) === null) return ok(job);
        return ok({ ...job, deploy: { ...d, warning: null } }, [notify(job, CHECKOUT_CLEAR)]);
      }
      return ok({ ...job, deploy: { ...d, warning: event.warning } });
    }

    case 'DeployUnblocked': {
      const d = job.deploy ?? null;
      if (d === null || d.state !== 'failed' || d.checkoutBlocked !== true || job.cleared !== null) return reject(job, 'no deploy is blocked by the checkout');
      const steps = d.steps.map((s) => ({ ...s, state: 'pending' as const, output: null }));
      return ok({ ...job, deploy: { ...d, state: 'asking', steps, error: null, warning: null, checkoutBlocked: false, diagnosis: null } }, [notify(job, CHECKOUT_CLEAR)]);
    }

    case 'DeployAnswered': {
      const d = job.deploy ?? null;
      if (d === null) return reject(job, 'no deploy is waiting');
      if (job.cleared !== null) return reject(job, 'the job is cleared from the board');
      if (d.state === 'none') return reject(job, d.byRelease === true ? SHIPS_IN_NEXT_RELEASE : noRecipe(d.repo));
      if (d.state === 'running') {
        // Only a held restart can be put off: its recipe has run, and it waits only for other jobs' steps to end.
        if (event.choice === 'not-now' && restartHeld(d)) {
          const steps = d.steps.map((s) => (s.state === 'running' ? { ...s, state: 'pending' as const } : s));
          return ok({ ...job, deploy: { ...d, state: 'not-now', steps, waitingFor: null, heldSince: null } }, [
            { type: 'EndHold' },
            notify(job, 'restart put off: queued jobs start again, and Deploy now on the job screen runs it later'),
          ]);
        }
        return reject(job, 'the deploy is already running');
      }
      if (d.state === 'done') return reject(job, 'it is already deployed');
      if (event.choice === 'yes') return startDeploy(job, { ...d, force: event.force === true });
      if (d.state === 'not-now') return ok(job);
      return ok({ ...job, deploy: { ...d, state: 'not-now' } }, [notify(job, 'deploy put off: Deploy now on the job screen runs it')]);
    }

    case 'DeployProgress': {
      const d = job.deploy ?? null;
      if (d?.state !== 'running') return reject(job, 'no deploy is running');
      // The hold's start is kept while it waits, so the job can say how long; it goes once nothing is waited for.
      const held = event.waitingFor !== null && event.waitingFor > 0;
      const heldSince = held ? (d.heldSince ?? at) : null;
      return ok({ ...job, deploy: { ...d, steps: event.steps, waitingFor: event.waitingFor, heldSince, sha: event.sha ?? d.sha, log: event.log ?? d.log } });
    }

    case 'StoppedForRestart':
      if (!job.running || job.step === null) return reject(job, 'no step is running');
      // As Cancel: killing the PR step could leave a branch pushed with no PR, or a PR the card doesn't know about.
      if (job.step === 'open-pr') return reject(job, OPENING_PR_REFUSAL);
      return stop(job, STOPPED_FOR_RESTART);

    case 'DeployEnded': {
      const d = job.deploy ?? null;
      if (d?.state !== 'running') return reject(job, 'no deploy is running');
      const sha = event.sha ?? d.sha;
      if (d.realigning === true) return reject(job, 'the host is being realigned: the deploy runs again once it has been');
      const ended: Deploy = { ...d, sha, steps: event.steps, log: event.log ?? d.log, waitingFor: null, heldSince: null, diagnosis: event.ok ? null : (event.diagnosis ?? null), checkoutBlocked: !event.ok && event.checkoutBlocked === true };
      const at = sha === null ? 'the merge' : shortSha(sha);
      if (event.ok && event.alreadyRunning === true) {
        return ok({ ...job, deploy: { ...ended, state: 'done', error: null, alreadyRunning: true } }, [notify(job, `ARIADNE already runs ${at}: no restart needed`)]);
      }
      if (event.ok) return ok({ ...job, deploy: { ...ended, state: 'done', error: null } }, [notify(job, d.restart ? `restarting ARIADNE with ${at}` : `deployed ${at}`)]);
      const error = event.error ?? 'it failed, with no reason given';
      return ok({ ...job, deploy: { ...ended, state: 'failed', error } }, [notify(job, `deploy of ${at} failed: ${error}`)]);
    }

    case 'DeployRealign': {
      const d = job.deploy ?? null;
      const why = realignRefusal(job, event.to);
      if (d === null || why !== null) return reject(job, why ?? 'no deploy is waiting');
      const diagnosis = d.diagnosis as Extract<LiveDiagnosis, { case: 'same-content' }>;
      return ok({ ...job, deploy: { ...d, state: 'running', realigning: true, warning: null } }, [
        { type: 'Realign', live: diagnosis.live, to: diagnosis.match },
        notify(job, `realigning ${diagnosis.host} to ${shortSha(diagnosis.match)}`),
      ]);
    }

    case 'DeployRealigned': {
      const d = job.deploy ?? null;
      if (d?.realigning !== true) return reject(job, 'no realign is running');
      const record: RealignRecord = { at, host: event.host, to: event.to, commands: event.commands, ok: event.ok, result: event.result };
      const realigns = [...(d.realigns ?? []), record];
      const where = `${event.host} to ${shortSha(event.to)}`;
      if (event.ok) {
        // The deploy runs again from its first step, so the deployedSha check is made again and the deploy carries on.
        const again = startDeploy(job, { ...d, realigning: false, realigns, diagnosis: null });
        return { ...again, effects: [notify(job, `realigned ${where}: deploying again`), ...again.effects] };
      }
      const error = `Realign ${where} failed: ${event.result.split(/\r?\n/)[0]?.trim() || 'no reason given'}`;
      return ok({ ...job, deploy: { ...d, state: 'failed', realigning: false, realigns, error } }, [notify(job, error)]);
    }

    case 'RepoPrOpened': {
      // One repo's PR of a job across repos, kept as soon as it is made (D41, MR7): the next repo's failure can't lose it.
      if (job.step !== 'open-pr') return reject(job, 'no PR is being opened');
      if (event.repo === null) return ok({ ...job, prUrl: event.prUrl, prOpenedAt: at, prDraft: event.prDraft ?? null });
      if (extraNamed(job, event.repo) === null) return reject(job, `the job has no repo ${event.repo}`);
      return ok(withExtraPr(job, event.repo, { url: event.prUrl, openedAt: at, prDraft: event.prDraft ?? null }));
    }

    case 'PrMergeRead': {
      // A job across repos reads each repo's PR on its own: the event names an extra, or null for the primary's (D41, MR7).
      if (event.repo !== undefined && event.repo !== null) {
        const x = extraNamed(job, event.repo);
        if (x === null) return reject(job, `the job has no repo ${event.repo}`);
        if (job.stage !== 'pr' || (x.pr?.url ?? null) === null || job.step !== null || job.running) return reject(job, `no PR of ${x.name} is open with no step on it`);
        if (x.pr?.state === 'merged') return reject(job, `the PR of ${x.name} has merged`);
        const was = x.pr?.merge ?? null;
        const read = {
          ...(event.pr === undefined ? {} : { pr: event.pr }),
          ...(event.checks === undefined ? {} : { checks: event.checks }),
        };
        // The same rule as the primary's: an unknown after a conflict keeps the conflict; any other read replaces it.
        const merge: PrMerge = event.state === 'unknown' && was?.state === 'conflicts' ? { ...was, ...read } : { state: event.state, files: event.files, at, ...read };
        return afterChainRead(withExtraPr(job, x.name, { merge, state: event.pr ?? x.pr?.state ?? null }), at);
      }
      // A read that lands while a step is on the job (Bring up to date) says nothing about the branch it leaves.
      if (job.stage !== 'pr' || job.prUrl === null || job.step !== null || job.running) return reject(job, 'no PR is open with no step on it');
      if (extrasOf(job).length > 0 && repoMerged(job, null)) return reject(job, 'the primary PR has merged');
      // UNKNOWN is the host still working it out. A conflict already read stands, so "It is merged" stays refused,
      // until the host says otherwise. Any other reading gives way to it, so Merge never acts on an older mergeable.
      const read = {
        ...(event.pr === undefined ? {} : { pr: event.pr }),
        ...(event.checks === undefined ? {} : { checks: event.checks }),
      };
      const prMerge: PrMerge =
        event.state === 'unknown' && job.prMerge?.state === 'conflicts'
          ? { ...job.prMerge, ...read }
          : { state: event.state, files: event.files, at, ...read };
      return extrasOf(job).length > 0 ? afterChainRead({ ...job, prMerge }, at) : afterRead({ ...job, prMerge }, at);
    }

    case 'BringUpToDate': {
      // A job across repos brings ONE repo's PR up to date: the event names an extra, or null for the primary's (D41, MR7).
      const repo = event.repo ?? null;
      if (extrasOf(job).length > 0 && (job.chain ?? null) !== null && job.chain?.stopped === null) return reject(job, 'the PRs are merging in order: wait for it to stop');
      if (repo !== null) {
        const x = extraNamed(job, repo);
        if (x === null) return reject(job, `the job has no repo ${repo}`);
        if (job.stage !== 'pr' || (x.pr?.url ?? null) === null) return reject(job, `no PR of ${x.name} is open`);
        if (job.running || job.step !== null) return reject(job, `${job.step ?? 'a step'} is on the job: wait for it to end`);
        if (x.pr?.merge?.state !== 'conflicts') return reject(job, `the PR of ${x.name} doesn't conflict with ${x.baseBranch}, by the last read`);
        return runStep(bumped({ ...job, mergeWhenReady: null, updateRepo: x.name }, 'reopened'), 'update', { mode: 'new' }, updateMessage(x.baseBranch), at);
      }
      if (!hasOpenPr(job)) return reject(job, 'no PR is open');
      if (job.running || job.step !== null) return reject(job, `${job.step ?? 'a step'} is on the job: wait for it to end`);
      if ((job.merging ?? null) !== null) return reject(job, 'the PR is being merged: wait for it to end');
      if (job.prMerge?.state !== 'conflicts') return reject(job, `the PR doesn't conflict with ${job.baseBranch}, by the last read`);
      // The job goes back to work after its PR was opened: the tier's record counts it as reopened.
      return runStep(bumped({ ...withoutUpdateRepo(job), mergeWhenReady: null }, 'reopened'), 'update', { mode: 'new' }, updateMessage(job.baseBranch), at);
    }

    case 'LeaveUpdate':
      if (job.step !== 'update' || job.running) return reject(job, 'no Bring up to date is waiting');
      if (job.waiting?.kind !== 'question' && job.stopped === null) return reject(job, 'no Bring up to date is waiting');
      // The job is back at the PR only once the branch is back where it was: nothing else runs on it meanwhile.
      return startAppStep({ ...job, approvals: [] }, 'leave-update', { type: 'AbortMerge' }, at);

    case 'InvestigationHandedOn':
      if (job.waiting?.kind !== 'repo-found') return reject(job, 'no investigation result is waiting');
      return close(job, `investigated: it's in ${event.repoName}; carried on as ${event.jobId}`, at);

    case 'TriageRepoAsked':
      if (!triageCarriesOn(job)) return reject(job, 'the triage has no code fix to carry on');
      if (job.waiting?.kind === 'triage-repo') return reject(job, 'the which-repo card is already up');
      return wait(job, { kind: 'triage-repo', candidates: event.candidates, why: event.why });

    case 'TriageHandedOn':
      if (job.kind !== 'triage' || job.outcome?.kind !== 'verdict') return reject(job, 'no triage verdict to carry on');
      if ((job.handedOn ?? null) !== null) return reject(job, 'the code fix has already been carried on');
      return ok({ ...job, handedOn: { jobId: event.jobId, repoName: event.repoName }, waiting: job.waiting?.kind === 'triage-repo' ? null : job.waiting }, [
        notify(job, `code fix carried on as ${event.jobId} in ${event.repoName}`),
      ]);

    case 'TriageRepoLater':
      if (job.waiting?.kind !== 'triage-repo') return reject(job, 'no which-repo question is waiting');
      return ok({ ...job, waiting: null, carryLater: true });

    case 'TriageVerdictApproved': {
      if (job.kind !== 'triage' || job.bulk !== true || job.outcome?.kind !== 'verdict' || job.stage !== 'done' || job.cleared !== null) {
        return reject(job, 'no bulk triage verdict to approve');
      }
      if (job.triageReview !== undefined) return reject(job, 'the verdict has already been approved');
      const was = job.outcome.verdict;
      const c = event.correction;
      const verdict: TriageVerdict = c ? { ...was, verdict: c.verdict ?? was.verdict, nextStep: c.nextStep } : was;
      const approved: Job = {
        ...job,
        outcome: { ...job.outcome, verdict },
        triageReview: { at, by: event.by, original: c ? { verdict: was.verdict, nextStep: was.nextStep } : null },
      };
      // The approved verdict (corrected or not) decides the carry-on: one corrected to code-fix starts a ticket job, one
      // corrected away from it does not. The Jira card is drafted first, as `triaged()` does; each stays its own approval.
      const drafted = withJira(ok(approved, []), 'verdict');
      return triageCarriesOn(drafted.job) ? { ...drafted, effects: [...drafted.effects, { type: 'StartFromTriage' }] } : drafted;
    }

    case 'Resume':
      if (job.stopped === null || job.step === null) return reject(job, 'job is not stopped');
      if (job.step === 'leave-update') return startAppStep(job, 'leave-update', { type: 'AbortMerge' }, at);
      if (!isClaudeStep(job.step)) return startCheckPr(job, at);
      return runStep(
        job,
        job.step,
        resumeOrNew(job.stepSessionId),
        `The app stopped this step: ${job.stopped.reason}. Carry on and finish the step.`,
        at,
      );

    case 'Cancel':
      if (job.stage === 'done') return reject(job, 'the job has already ended');
      // Killing the PR step could leave a branch pushed with no PR, or a PR the card doesn't know about.
      if (job.running && job.step === 'open-pr') return reject(job, 'the PR is being opened: cancel once that ends');
      // Likewise a PR that may merge after the card says the job ended.
      if ((job.merging ?? null) !== null || anyMerging(job)) return reject(job, 'the PR is being merged: cancel once that ends');
      // Likewise a remote half made, and an entry in repos.json for a job that has ended.
      if (job.waiting?.kind === 'create-remote' && job.waiting.state === 'creating') {
        return reject(job, 'the remote is being made: cancel once that ends');
      }
      // And a project file half decided: the write is all or nothing, but the card must say which.
      if (job.waiting?.kind === 'approve-phase' && job.waiting.state === 'adding') {
        return reject(job, 'the phase is being added: cancel once that ends');
      }
      return close(job, 'cancelled by Nick', at);

    case 'CreateRemoteAnswered': {
      const w = job.waiting;
      if (w?.kind !== 'create-remote') return reject(job, 'no new repo is waiting on its remote');
      if (w.state === 'creating') return reject(job, 'the remote is already being made');
      // The local repo is Nick's: closing removes a job's worktrees, and this job has none yet.
      if (!event.yes) {
        // A failed try may have got part of the way (made the repo, then the push failed): the record must say so.
        const remote =
          w.state === 'failed'
            ? `${w.owner}/${w.name} may already be on ${hostName(w.host)} from the try that failed: check there, and delete it if you don't want it`
            : `nothing was made on ${hostName(w.host)}`;
        return close(job, `kept the local repo at ${job.repoPath}; ${remote}`, at);
      }
      return ok({ ...job, waiting: { ...w, state: 'creating', error: null } }, [{ type: 'CreateRemote' }]);
    }

    case 'RemoteCreated': {
      const w = job.waiting;
      if (w?.kind !== 'create-remote' || w.state !== 'creating') return reject(job, 'no remote is being made');
      if (event.ok) {
        // An ordinary queued job now: the scheduler starts it.
        return ok({ ...job, waiting: null }, [notify(job, `made ${w.owner}/${w.name} on ${hostName(w.host)} and pushed main`)]);
      }
      const error = event.error ?? 'it failed, with no reason given';
      return ok({ ...job, waiting: { ...w, state: 'failed', error } }, [notify(job, `couldn't make the remote: ${error}`)]);
    }

    case 'Clear': {
      const refusal = clearRefusal(job);
      if (refusal !== null) return reject(job, refusal);
      if (prStillOpen(job) && event.anyway !== true) return reject(job, PR_OPEN_QUESTION);
      return clear(job, false, at);
    }

    case 'MirrorFailed': {
      if (job.cleared !== null) return reject(job, 'the job is cleared');
      const issue = event.issue;
      const same = (i: MirrorIssue): boolean => i.remote === issue.remote && i.kind === issue.kind;
      const have = mirrorIssuesOf(job);
      const issues = have.some(same) ? have.map((i) => (same(i) ? issue : i)) : [...have, issue];
      return ok({ ...job, mirrorIssues: issues }, [notify(job, mirrorLine(issue))]);
    }

    case 'MirrorDone': {
      const left = mirrorIssuesOf(job).filter((i) => !mirrorMatches(i, event));
      if (left.length === mirrorIssuesOf(job).length) return reject(job, `no mirror issue for ${event.remote}`);
      return ok({ ...job, mirrorIssues: left }, [notify(job, `mirrored to ${event.remote}`)]);
    }

    case 'MirrorRetry': {
      const matching = mirrorIssuesOf(job).filter((i) => mirrorMatches(i, event));
      if (matching.length === 0) return reject(job, `no mirror issue for ${event.remote}`);
      const retry = matching.filter(mirrorRetryable);
      if (retry.length === 0) return reject(job, `${event.remote}'s trunk has diverged: bring it back in line by hand, then dismiss the card`);
      return ok(
        job,
        retry.map((i): Effect => ({ type: 'RetryMirror', remote: i.remote, kind: i.kind as 'push' | 'trunk', ...(i.branch === undefined ? {} : { branch: i.branch }) })),
      );
    }

    case 'MirrorDismiss': {
      const left = mirrorIssuesOf(job).filter((i) => !mirrorMatches(i, event));
      if (left.length === mirrorIssuesOf(job).length) return reject(job, `no mirror issue for ${event.remote}`);
      return ok({ ...job, mirrorIssues: left }, [notify(job, `dismissed the mirror card for ${event.remote}`)]);
    }

    case 'AutoClear': {
      const refusal = clearRefusal(job);
      if (refusal !== null) return reject(job, refusal);
      // A diverged mirror never disappears with the board's tidy-up: Nick sees it, or clears the job himself.
      if (mirrorIssuesOf(job).length > 0) return reject(job, 'a mirror needs you: only Nick clears it');
      if (prStillOpen(job)) return reject(job, 'its PR is still open: only Nick clears it');
      // The hand off is the product: handoff.md lives only in the worktree, so no one but Nick clears it.
      if (isHandedOff(job)) return reject(job, 'it was handed off: only Nick clears it');
      if (Date.parse(at) - Date.parse(job.stageSince) <= AUTO_CLEAR_MS) return reject(job, 'it has been in Done 7 days or less');
      return clear(job, true, at);
    }

    case 'Interrupted':
      // Nothing runs, reruns or is cleaned up: Nick chooses Resume or Cancel. Resume carries on as it does after any stop.
      job = interrupted(job, at);
      if (!job.running || job.step === null) return ok(job);
      return stop(job, `Interrupted while ${job.step} was running`);

    case 'AppRestarted':
      job = interrupted(job, at);
      if (!job.running || job.step === null) return ok(job);
      if (job.step === 'check-pr') return startCheckPr(job, at);
      // Undoing is safe to run again: the mark of where the branch was stays until the undo has finished.
      if (job.step === 'leave-update') return startAppStep(job, 'leave-update', { type: 'AbortMerge' }, at);
      if (job.step === 'open-pr') {
        return stop(job, 'the app restarted while opening the PR. Check the branch and the PR, then Resume');
      }
      return runStep(
        { ...job, approvals: [] },
        job.step,
        resumeOrNew(job.stepSessionId),
        'The app restarted while this step was running. Carry on and finish the step.',
        at,
      );

    case 'JiraWritesProposed': {
      // The moment's writes take the place of its read, so they keep their turn in the order.
      const have = new Set(job.jiraWrites.map((w) => w.id));
      const fresh = event.writes.filter((w) => !have.has(w.id)).map((w): JiraWrite => ({ ...w, state: 'proposed', result: null }));
      const read = readId(event.moment);
      const writes = job.jiraWrites.some((w) => w.id === read)
        ? job.jiraWrites.flatMap((w) => (w.id === read ? fresh : [w]))
        : [...job.jiraWrites, ...fresh];
      const said = fresh.length > 0 ? `Jira writes to approve: ${fresh.map((w) => w.title).join('; ')}` : `nothing to write to Jira for the ${event.moment}`;
      return afterClaim(ok({ ...job, jiraWrites: writes }, [notify(job, said)]), at);
    }

    case 'JiraReadFailed': {
      const read = job.jiraWrites.find((w) => w.id === readId(event.moment));
      if (!read || read.state !== 'writing') return reject(job, `no read for the ${event.moment} writes is going`);
      const failed = replaceWrite(job, { ...read, state: 'failed', result: event.reason });
      if (event.signIn) return ok(withHold(failed, event.signIn), [notify(job, `couldn't read Jira for the ${event.moment} writes: ${signInLine(event.signIn)}`)]);
      return ok(failed, [notify(job, `couldn't read Jira for the ${event.moment} writes: ${event.reason}`)]);
    }

    case 'JiraWriteRevise': {
      const next = nextJiraWrite(job);
      if (next === null || next.id !== event.id) return reject(job, next ? `${next.title} comes first` : 'no Jira write is waiting');
      if (!canRevise(next)) return reject(job, `${next.title} has no text to revise`);
      if (next.state !== 'proposed' && next.state !== 'failed') return reject(job, `${next.title} is already being written`);
      if (revisingOf(next)) return reject(job, `Claude is already revising ${next.title}`);
      if (job.running) return reject(job, 'a step is running on this job: ask again once it has ended');
      const instruction = event.instruction.trim();
      if (instruction === '') return reject(job, 'say what to change first');
      const text = event.text.trim() === '' ? next.value : event.text;
      const said = notify(job, `asked Claude to revise ${next.title}: ${instruction.slice(0, 80)}`);
      return ok(replaceWrite(job, { ...next, revising: true, reviseError: null, revisedFrom: text }), [said, { type: 'ReviseJira', id: next.id, text, instruction }]);
    }

    case 'JiraWriteRevised': {
      const w = job.jiraWrites.find((x) => x.id === event.id);
      if (!w || !revisingOf(w)) return reject(job, `Claude is not revising ${w ? w.title : event.id}`);
      if (!event.ok) {
        return ok(replaceWrite(job, { ...w, revising: false, reviseError: event.reason, revisedFrom: null }), [notify(job, `revision of ${w.title} failed: ${event.reason}`)]);
      }
      // What the revision started from is Nick's own text, edits included, so it is kept in the log; the draft as the
      // card held it is kept too when his edit differs. Oldest first, none twice.
      const earlier = [...draftsOf(w), w.value, w.revisedFrom ?? ''].filter((t, i, all) => t !== '' && all.indexOf(t) === i);
      return ok(replaceWrite(job, { ...w, value: event.text, revising: false, reviseError: null, revisedFrom: null, drafts: earlier }), [notify(job, `revised ${w.title}`)]);
    }

    case 'JiraWriteApproved': {
      const next = nextJiraWrite(job);
      if (next === null || next.id !== event.id) return reject(job, next ? `approve ${next.title} first: writes are made in order` : 'no Jira write is waiting');
      if (revisingOf(next)) return reject(job, `Claude is still revising ${next.title}`);
      if (next.state !== 'proposed' && next.state !== 'failed') return reject(job, `${next.title} is already being written`);
      // Nick's answer by hand: a twg hold on this write has done its job.
      const answered = clearHold(job, 'twg');
      if (next.kind === 'read') {
        return ok(replaceWrite(answered, { ...next, state: 'writing', result: null }), [{ type: 'ProposeJira', moment: next.value as JiraMoment }]);
      }
      const value = event.value?.trim() ? event.value.trim() : next.value;
      if (hasGap(value)) return reject(job, 'fill in the parts in square brackets first');
      const writing: JiraWrite = { ...next, value, state: 'writing', result: null };
      return ok(replaceWrite(answered, writing), [{ type: 'WriteJira', write: writing }]);
    }

    case 'JiraWriteSkipped': {
      const next = nextJiraWrite(job);
      if (next === null || next.id !== event.id) return reject(job, next ? `${next.title} comes first` : 'no Jira write is waiting');
      if (revisingOf(next)) return reject(job, `Claude is still revising ${next.title}`);
      if (next.state === 'writing') return reject(job, `${next.title} is already being written`);
      return afterClaim(ok(replaceWrite(clearHold(job, 'twg'), { ...next, state: 'skipped', result: 'skipped by Nick' })), at);
    }

    case 'JiraWriteEnded': {
      const w = job.jiraWrites.find((x) => x.id === event.id);
      if (!w || w.state !== 'writing') return reject(job, `no Jira write ${event.id} is being written`);
      const ended = replaceWrite(job, { ...w, state: event.ok ? 'done' : 'failed', result: event.result });
      const hold = !event.ok && event.signIn ? event.signIn : null;
      return afterClaim(
        ok(hold ? withHold(ended, hold) : ended, [
          notify(job, `${w.title}: ${event.ok ? 'done' : `FAILED: ${hold ? signInLine(hold) : event.result}`}`),
        ]),
        at,
      );
    }

    case 'SignedIn': {
      const hold = holdOn(job, event.tool);
      if (hold === null) return reject(job, `the job isn't held on ${event.tool}'s sign-in`);
      // Only this tool's hold goes: another tool's, on the job's other wait, stays until that tool signs in.
      const freed = clearHold(job, event.tool);
      const said = notify(job, `${hold.tool} is ${hold.missing ? 'installed' : 'signed in'} again: carrying on`);
      // open-pr stopped on gh's sign-in: gh couldn't have opened a PR while signed out, so there is none to look for
      // (Resume's check-pr would ask about the branch it pushed): open it again, pushing the branch again (no force).
      if (hold.tool === 'gh' && freed.stopped !== null && freed.step === 'open-pr') {
        const opened = startOpenPr(freed, true, at);
        return { ...opened, effects: [said, ...opened.effects] };
      }
      // A stopped step carries on exactly as Resume does: its session is told why it stopped.
      if (hold.tool !== 'twg' && freed.stopped !== null && freed.step !== null) {
        const resumed = transition(freed, { type: 'Resume' }, at);
        return resumed.rejected === null ? { ...resumed, effects: [said, ...resumed.effects] } : ok(freed);
      }
      const next = nextJiraWrite(freed);
      if (hold.tool === 'twg' && next?.state === 'failed' && next.kind === 'read') {
        // A read writes nothing, so it is made again by itself.
        return ok(replaceWrite(freed, { ...next, state: 'writing', result: null }), [said, { type: 'ProposeJira', moment: next.value as JiraMoment }]);
      }
      if (next?.state === 'failed') {
        // A write is never made again without Nick's approval in this job: it goes back to its card.
        return ok(freed, [notify(job, `${hold.tool} is signed in again: approve ${next.title} to try it again`)]);
      }
      return ok(freed, [said]);
    }
  }
}

/** Takes off a hold on one of `tools`, if the job has one: an answer by hand settles it. */
function clearHold(job: Job, ...tools: SignInTool[]): Job {
  const holds = holdsOf(job);
  return holds.some((h) => tools.includes(h.tool)) ? { ...job, signIn: holds.filter((h) => !tools.includes(h.tool)) } : job;
}

/** Puts on a hold, replacing only one on the same tool: a hold on another tool stays. */
function withHold(job: Job, hold: SignInHold): Job {
  return { ...job, signIn: [...holdsOf(job).filter((h) => h.tool !== hold.tool), hold] };
}

/**
 * A ticket job proposes its Jira writes at the moment that has just come. Reading the ticket to draft them is on
 * the list too, as a read in progress: if the app stops before the writes are drafted, the read is there to retry.
 */
function withJira(t: Transition, moment: JiraMoment): Transition {
  const job = t.job;
  if (t.rejected !== null || job.ticketKey === null || job.jiraWrites.some((w) => w.id === readId(moment))) return t;
  const read: JiraWrite = {
    id: readId(moment),
    ticket: job.ticketKey,
    kind: 'read',
    value: moment,
    comment: null,
    title: `Read ${job.ticketKey} to draft the ${moment} writes`,
    state: 'writing',
    result: null,
  };
  return { ...t, job: { ...job, jiraWrites: [...job.jiraWrites, read] }, effects: [...t.effects, { type: 'ProposeJira', moment }] };
}

const readId = (moment: JiraMoment): string => `read-${moment}`;

/** The claim's Jira writes (or the read that drafts them) not yet made or skipped. */
function claimPending(job: Job): boolean {
  return job.jiraWrites.some((w) => (w.id === readId('claim') || w.id.startsWith('claim-')) && w.state !== 'done' && w.state !== 'skipped');
}

/** The build starts once the claim's Jira writes are made or skipped, so colleagues see the ticket picked up first. */
function startBuild(job: Job, at: string): Transition {
  if (!claimPending(job)) return runStep(job, 'build', { mode: 'new' }, null, at);
  return wait({ ...moveStage(job, 'building', at), step: 'build' }, { kind: 'claim-first' });
}

/** A build held for the claim starts as soon as the last claim write is made or skipped. */
function afterClaim(t: Transition, at: string): Transition {
  if (t.job.waiting?.kind !== 'claim-first' || claimPending(t.job)) return t;
  const started = runStep(t.job, 'build', { mode: 'new' }, null, at);
  return { ...started, effects: [...t.effects, ...started.effects] };
}

function replaceWrite(job: Job, write: JiraWrite): Job {
  return { ...job, jiraWrites: job.jiraWrites.map((w) => (w.id === write.id ? write : w)) };
}

/** A revision the app was waiting on when it stopped: the draft is as it was, and the box is there to ask again. */
export const REVISE_INTERRUPTED = 'the app stopped while Claude was revising: ask again';

/** A write the app was making when it stopped may or may not have happened: Nick checks, then retries or skips. */
function writesInterrupted(job: Job): Job {
  if (!job.jiraWrites.some((w) => w.state === 'writing' || revisingOf(w))) return job;
  return {
    ...job,
    jiraWrites: job.jiraWrites.map((w) =>
      revisingOf(w)
        ? { ...w, revising: false, revisedFrom: null, reviseError: REVISE_INTERRUPTED }
        : w.state !== 'writing'
        ? w
        : {
            ...w,
            state: 'failed',
            result: w.kind === 'read' ? 'the app stopped while reading Jira: Retry' : `the app stopped during this write: check ${w.ticket} in Jira, then Retry or Skip`,
          },
    ),
  };
}

/** A remote the app was making when it stopped may be half made: Nick checks, then Yes carries on from what's there. */
function remoteInterrupted(job: Job): Job {
  const w = job.waiting;
  if (w?.kind !== 'create-remote' || w.state !== 'creating') return job;
  const error = `the app restarted while making the remote: check ${hostName(w.host)}, then Yes to carry on`;
  return { ...job, waiting: { ...w, state: 'failed', error } };
}

/**
 * A deploy the app was running when it stopped may be half done: Nick checks, then Retry runs it from the top.
 * restart-self records the deploy as done before the app quits, so its own restart isn't caught here.
 */
export const DEPLOY_INTERRUPTED = 'the app stopped during the deploy: check, then Retry';

function deployInterrupted(job: Job): Job {
  const d = job.deploy ?? null;
  if (d?.state !== 'running') return job;
  const steps = d.steps.map((s) => (s.state === 'running' ? { ...s, state: 'failed' as const } : s));
  return { ...job, deploy: { ...d, state: 'failed', steps, error: DEPLOY_INTERRUPTED, waitingFor: null, heldSince: null, realigning: false } };
}

/**
 * The PR merged: seen by the PR watch, marked by Nick, or merged by the app. The job goes to Done, proposes the merged
 * Jira writes, and plans the deploy on the merge commit (read from the PR when `sha` is null).
 */
function merged(job: Job, sha: string | null, at: string): Transition {
  const done: Job = { ...moveStage(job, 'done', at), step: null, waiting: null, prMerge: null, merging: null, mergeWhenReady: null, mergeError: null };
  const t = withJira(ok(done), 'merged');
  return { ...t, effects: [...t.effects, { type: 'PlanDeploy', sha }, { type: 'MirrorTrunk' }] };
}

/** Whether a mirror issue is the one an event names: the remote, and the kind when it names one. */
function mirrorMatches(issue: MirrorIssue, event: { remote: string; kind?: MirrorIssue['kind'] }): boolean {
  return issue.remote === event.remote && (event.kind === undefined || issue.kind === event.kind);
}

/** The app merges the PR: Nick's Merge, or his Merge when checks pass once they have. The only way to the MergePr effect. */
function startMerging(job: Job, said: string, at: string): Transition {
  return ok({ ...job, merging: { at }, mergeWhenReady: null, mergeError: null }, [{ type: 'MergePr' }, notify(job, said)]);
}

// ---- The merge chain of a job across repos (D41, MR8) ----------------------------------------------------------------------------
// A single-repo job reaches none of this: every entry is behind `extrasOf(job).length > 0`, and no key it adds is ever put on one.

/** Whether any repo of the job has a merge going. */
function anyMerging(job: Job): boolean {
  return (job.merging ?? null) !== null || extrasOf(job).some((x) => (x.pr?.merging ?? null) !== null);
}

/** Why a primary name and merge order can't stand for this job: they must name its repos, each once. Null when they can. */
function chainNamesProblem(job: Job, primary: string, order: readonly string[]): string | null {
  const names = [primary, ...extrasOf(job).map((x) => x.name)].map((n) => n.toLowerCase()).sort();
  const given = order.map((n) => n.toLowerCase()).sort();
  if (names.length !== given.length || names.some((n, i) => n !== given[i])) return "the merge order doesn't name the job's repos";
  return null;
}

/** The job with every repo's Merge when checks pass off. */
function disarmed(job: Job): Job {
  const next: Job = (job.mergeWhenReady ?? null) === null ? job : { ...job, mergeWhenReady: null };
  const extras = extrasOf(next);
  if (!extras.some((x) => (x.pr?.mergeWhenReady ?? null) !== null)) return next;
  return { ...next, extras: extras.map((x) => ((x.pr?.mergeWhenReady ?? null) === null || !x.pr ? x : { ...x, pr: { ...x.pr, mergeWhenReady: null } })) };
}

/** The chain stops at a repo, with why: every repo is disarmed, nothing more merges, and the card says where. */
function stopChain(job: Job, name: string, reason: string, at: string): Transition {
  const c = job.chain ?? null;
  if (c === null) return ok(job);
  const stopped: Job = { ...disarmed(job), chain: { ...c, armed: false, stopped: { repo: name, reason, at } } };
  return ok(stopped, [notify(job, chainStopLine(stopped, stopped.chain as MergeChain))]);
}

/** A merge started for one repo of the chain: the only way to the MergeRepo effect. */
function startRepoMerge(job: Job, slot: string | null, name: string): Transition {
  return ok(withRepoPr(job, slot, { merging: { at: job.chain?.at ?? job.stageSince }, mergeError: null, mergeWhenReady: null }), [
    { type: 'MergeRepo', repo: slot },
    notify(job, `merging the PR of ${name}`),
  ]);
}

/** Every repo is merged and its deploy is settled: the job is Done, and only now are its merged Jira writes drafted. */
function finishChain(job: Job, at: string): Transition {
  const done: Job = { ...moveStage(job, 'done', at), step: null, waiting: null, merging: null, mergeWhenReady: null, mergeError: null, chain: null };
  return withJira(ok(done, [notify(job, `all ${extrasOf(job).length + 1} PRs are merged and deployed`)]), 'merged');
}

/**
 * Where the chain goes next. The first repo, in merge order, that isn't merged and deployed decides: a merged repo whose deploy isn't
 * settled holds the chain (a deploy that asks holds it at its card; one that failed or was put off is retried, from Retry), an unmerged
 * one is merged if it may be, waited for (armed, checks running), left to its owner (a PR on another host) or stops the chain with why.
 * Every repo merged and deployed ends the job. Does nothing for a job with no chain, one that stopped, or a step on the job.
 */
function advanceChain(job: Job, at: string): Transition {
  const c = job.chain ?? null;
  if (c === null || c.stopped !== null || job.step !== null || job.running || job.cleared !== null) return ok(job);
  for (const name of c.order) {
    const slot = slotOfName(c.primary, name);
    if (repoMerged(job, slot)) {
      const d = deployOfRepo(job, slot);
      if (deploySettled(d)) continue;
      // Reached only from Retry: a deploy that failed, or was put off, runs again; it is Yes on its card.
      if (d !== null && (d.state === 'failed' || d.state === 'not-now')) return transition(job, { type: 'DeployAnswered', choice: 'yes', extra: slot }, at);
      return ok(job);
    }
    const now = chainStepNow(job, slot, c.armed);
    if (now.do === 'wait') return ok(job);
    if (now.do === 'by-hand') return ok(job, [notify(job, `merge the PR of ${name} in its own host: the chain carries on once ARIADNE sees it merged`)]);
    if (now.do === 'stop') return stopChain(job, name, now.reason, at);
    return startRepoMerge(job, slot, name);
  }
  return finishChain(job, at);
}

/** What a read means to a chain: it carries on when it is armed and the repo whose turn it is can now merge, or stops on what can't. */
function afterChainRead(job: Job, at: string): Transition {
  const c = job.chain ?? null;
  if (c === null || c.stopped !== null) return ok(job);
  return advanceChain(job, at);
}

/**
 * One repo's PR merged (the app's own merge, the PR watch, or Nick's It is merged): recorded on that repo, its deploy planned, and the
 * primary's mirrors followed. The job stays at its PRs until every repo is merged and deployed. A chain stopped at this repo carries on.
 */
function repoMergedDone(job: Job, slot: string | null, sha: string | null, at: string): Transition {
  let next = withRepoPr(job, slot, { state: 'merged', sha, merging: null, mergeWhenReady: null, mergeError: null });
  if (slot !== null) next = withExtraPr(next, slot, { state: 'merged', sha });
  const c = next.chain ?? null;
  if (c !== null && c.stopped !== null && slotOfName(c.primary, c.stopped.repo) === slot) next = { ...next, chain: { ...c, stopped: null } };
  const name = deployOfRepo(job, slot)?.repo ?? (slot ?? 'the primary repo');
  return ok(next, [{ type: 'PlanDeploy', sha, ...(slot === null ? {} : { repo: slot }) }, ...(slot === null ? [{ type: 'MirrorTrunk' } as Effect] : []), notify(job, `the PR of ${name} merged`)]);
}

/** PrMerged for a job across repos: one repo's PR, named by `repo` (missing: the primary's). */
function prMergedRepo(job: Job, event: Extract<JobEvent, { type: 'PrMerged' }>, at: string): Transition {
  const slot = event.repo ?? null;
  const x = slot === null ? null : extraNamed(job, slot);
  if (slot !== null && x === null) return reject(job, `the job has no repo ${slot}`);
  const pr = prOf(job, slot);
  const name = x?.name ?? 'the primary repo';
  if (pr.url === null || job.stage !== 'pr') return reject(job, `no PR of ${name} is open`);
  if (event.sha !== undefined && !isSha(event.sha)) return reject(job, `${event.sha} is not a commit sha`);
  if (job.step !== null) return reject(job, `${job.step} is on the job: wait for it to end`);
  if (repoMerged(job, slot)) return reject(job, `the PR of ${name} has already merged`);
  if (event.sha === undefined && pr.merge?.state === 'conflicts') return reject(job, `the PR of ${name} conflicts with ${x?.baseBranch ?? job.baseBranch}: Bring up to date first`);
  return repoMergedDone(job, slot, event.sha ?? null, at);
}

/** Merge when checks pass for a job across repos: every repo is armed and the chain merges them in order as each passes (or cancels it). */
function mergeWhenReadyChain(job: Job, event: Extract<JobEvent, { type: 'MergeWhenReady' }>, at: string): Transition {
  const c = job.chain ?? null;
  if (!event.on) {
    if (c === null || !c.armed) return reject(job, 'Merge when checks pass is not on');
    return ok({ ...disarmed(job), chain: null }, [notify(job, 'Merge when checks pass cancelled: nothing will merge by itself')]);
  }
  if (c !== null && c.stopped === null) return ok(job);
  if (event.chain === undefined) return reject(job, "the merge order isn't known: try again");
  const { primary, order } = event.chain;
  const bad = chainNamesProblem(job, primary, order);
  if (bad !== null) return reject(job, bad);
  if (job.stage !== 'pr' || job.cleared !== null) return reject(job, 'the job is not at its PRs');
  if (job.step !== null || job.running) return reject(job, `${job.step ?? 'a step'} is on the job: wait for it to end`);
  if (anyMerging(job)) return reject(job, 'a PR is being merged: wait for it to end');
  const refusal = mergeAllBlock(job, primary, order, true);
  if (refusal !== null) return reject(job, refusal);
  let armed: Job = { ...job, chain: { at, primary, order, armed: true, stopped: null }, mergeError: null };
  for (const name of order) {
    const slot = slotOfName(primary, name);
    if (!repoMerged(armed, slot)) armed = withRepoPr(armed, slot, { mergeWhenReady: { at } });
  }
  return advanceChain(armed, at);
}

/**
 * The deploy events of a job across repos. The rules are the single-repo ones, unchanged: they run on a view of the job whose `deploy`
 * is this repo's and which is in Done, and only the deploy comes back, to the repo's own slot. Then the chain, if one is going, reads
 * what the deploy did: done or none carries it on, a failure or Not now stops it, and Yes on a deploy where it stopped starts it again.
 */
function repoDeploy(job: Job, event: JobEvent & { extra?: string | null }, at: string): Transition {
  const slot = event.extra ?? null;
  if (slot !== null && extraNamed(job, slot) === null) return reject(job, `the job has no repo ${slot}`);
  if (event.type === 'DeployPlanned' && !repoMerged(job, slot)) return reject(job, `the PR of ${event.repo} has not merged: no deploy to plan`);
  const view: Job = { ...job, deploy: deployOfRepo(job, slot), stage: 'done', closed: null };
  const { extra: _extra, ...plainEvent } = event;
  const inner = step(view, plainEvent as JobEvent, at);
  if (inner.rejected !== null) return reject(job, inner.rejected);
  const label = inner.job.deploy?.repo ?? slot ?? 'the primary repo';
  const effects = inner.effects.map((e): Effect => {
    if (e.type === 'Notify') return { ...e, text: e.text.replace(/^([^:]*): /, `$1: ${label}: `) };
    if ((e.type === 'Deploy' || e.type === 'Realign') && slot !== null) return { ...e, repo: slot };
    return e;
  });
  const next = withRepoPr(job, slot, { deploy: inner.job.deploy ?? null });
  return afterDeploy({ job: next, effects, rejected: null }, slot, at);
}

function afterDeploy(t: Transition, slot: string | null, at: string): Transition {
  let job = t.job;
  const d = deployOfRepo(job, slot);
  let c = job.chain ?? null;
  if (d === null) return t;
  if (c !== null && c.stopped !== null && slotOfName(c.primary, c.stopped.repo) === slot && d.state === 'running') {
    // Retry from the repo it stopped at: the deploy runs again, and the chain carries on once it is done.
    job = { ...job, chain: { ...c, stopped: null } };
    c = job.chain as MergeChain;
  }
  const more = (next: Transition): Transition => ({ ...next, effects: [...t.effects, ...next.effects] });
  const name = c === null ? '' : nameOfSlot(c.primary, slot);
  if (c !== null && c.stopped === null) {
    if (d.state === 'failed') return more(stopChain(job, name, `its deploy failed: ${d.error ?? 'no reason given'}`, at));
    if (d.state === 'not-now') return more(stopChain(job, name, 'its deploy was put off: Deploy now runs it', at));
    if (d.state === 'done' || d.state === 'none') return more(advanceChain(job, at));
    return { ...t, job };
  }
  // No chain: PRs merged by hand. The job is Done once the last is merged and deployed.
  if (c === null && allSettled(job)) return more(finishChain(job, at));
  return { ...t, job };
}

/** A restart: what each repo was doing is as for a single-repo job (a merge may have landed, a deploy is failed to retry), and a chain going stops there. */
function interrupted(job: Job, at: string): Job {
  const plain = (j: Job): Job => mergeInterrupted(deployInterrupted(phaseInterrupted(remoteInterrupted(writesInterrupted(j)))));
  if (extrasOf(job).length === 0) return plain(job);
  const c = job.chain ?? null;
  const hit =
    c === null || c.stopped !== null
      ? null
      : (c.order.find((name) => {
          const slot = slotOfName(c.primary, name);
          return prOf(job, slot).merging !== null || deployOfRepo(job, slot)?.state === 'running';
        }) ?? null);
  let next = plain(job);
  next = {
    ...next,
    extras: extrasOf(next).map((x) => {
      if (!x.pr) return x;
      const view = mergeInterrupted(deployInterrupted({ ...next, merging: x.pr.merging, mergeError: x.pr.mergeError, deploy: x.pr.deploy }));
      return { ...x, pr: { ...x.pr, merging: view.merging ?? null, mergeError: view.mergeError ?? null, deploy: view.deploy ?? null } };
    }),
  };
  return hit === null || c === null ? next : stopChain(next, hit, 'the app stopped while it was merging or deploying: check, then Retry', at).job;
}

/** How the notes begin that also go to the desktop: Merge when checks pass gave up, or a merge failed. */
export const MERGE_GAVE_UP = 'Merge when checks pass gave up';
export const MERGE_FAILED = "couldn't merge the PR";

/** What a read means for Merge when checks pass: merge once it may, give up on a failure or a conflict, else keep waiting. */
function afterRead(job: Job, at: string): Transition {
  if ((job.mergeWhenReady ?? null) === null) return ok(job);
  if (mergeBlock(job) === null) return startMerging(job, 'the checks have passed: merging the PR', at);
  const why = mergeGivesUp(job);
  if (why === null) return ok(job);
  return ok({ ...job, mergeWhenReady: null }, [notify(job, `${MERGE_GAVE_UP}: ${why}`)]);
}

/** A merge the app was making when it stopped may have landed: the PR watch sees it if it did, and Merge is offered again if not. */
function mergeInterrupted(job: Job): Job {
  if ((job.merging ?? null) === null) return job;
  return { ...job, merging: null, mergeError: 'the app stopped while merging: if the PR merged, the app sees it within a few minutes' };
}

const CHECKOUT_CLEAR = 'the checkout is clear now: Deploy now runs it';

/**
 * Runs the recipe from its first step: Retry and Deploy now are the same as Yes. Each attempt has its own log, so the
 * last one's is dropped until this one makes its file (Open log never opens an older attempt's).
 */
function startDeploy(job: Job, d: Deploy): Transition {
  const steps = d.steps.map((s) => ({ ...s, state: 'pending' as const, output: null }));
  return ok({ ...job, deploy: { ...d, state: 'running', steps, error: null, waitingFor: null, heldSince: null, alreadyRunning: false, log: null, warning: null, diagnosis: null } }, [
    { type: 'Deploy', sha: d.sha },
  ]);
}

/**
 * Why Realign can't be pressed now, or null: the deploy must have failed its deployedSha check as the same content under
 * another commit id, with nothing refusing it, and `to` must be the commit the card showed.
 */
export function realignRefusal(job: Job, to: string): string | null {
  const d = job.deploy ?? null;
  if (d === null) return 'no deploy is waiting';
  if (job.cleared !== null) return 'the job is cleared from the board';
  if (d.state !== 'failed' || d.realigning === true) return 'Realign is only for a failed deploy that is not already realigning';
  const diagnosis = d.diagnosis ?? null;
  if (diagnosis?.case !== 'same-content') return 'there is nothing to realign: the failed check did not find the same content under another commit id';
  if (diagnosis.refused !== null) return `Realign is refused: ${diagnosis.refused}`;
  if (diagnosis.match !== to) return `the card has changed: it no longer offers ${to.slice(0, 7)}`;
  return null;
}

/** Why a job stopped when Nick chose Restart now on a held restart. Resume carries on its session. */
export const STOPPED_FOR_RESTART = "Stopped for ARIADNE's restart";
/** Restart now (and StoppedForRestart) while a job's PR is being opened. */
export const OPENING_PR_REFUSAL = 'the PR is being opened: Restart now once that ends';

/** What the job says in an installed copy, where a merged ARIADNE job reaches the app in a release, not a restart. */
export const SHIPS_IN_NEXT_RELEASE = 'merged: ships in the next release (this app is installed, so it updates from releases, not from a restart)';

/** What the job says when its repo has no recipe. */
export function noRecipe(repo: string): string {
  return `no deploy recipe for ${repo}: nothing deployed`;
}

/**
 * A phase the app was adding when it stopped: the write is all or nothing, and run again it adds nothing twice, so
 * Approve is safe to press again.
 */
function phaseInterrupted(job: Job): Job {
  const w = job.waiting;
  if (w?.kind !== 'approve-phase' || w.state !== 'adding') return job;
  return { ...job, waiting: { ...w, state: 'failed', error: 'the app restarted while adding the phase: Approve to try again' } };
}

/** What goes before Nick's answer to a planned job's questions, at the end of its request. */
const LIMIT_NAME: Record<LimitKey, string> = { cost: 'the job cost limit', retries: 'the rounds limit', runMinutes: 'the running time limit', stepCost: 'the step cost limit' };

export const ANSWERS_LEAD = "Nick's answers before the start:";

/** What understand is told when Nick carried on past its hand-off: there is still no brief, so it writes one. */
export function carryOnMessage(reason?: { summary: string; limit: string }): string {
  return (
    `The engineer chose to carry on past your hand-off${reason ? ` (${reason.limit})` : ''}. Don't write handoff.md again unless it is impossible: ` +
    'write brief.md and done-when.md (or found.md for an investigation) for the work, as small as it can be done.'
  );
}

export const FIX_MESSAGE =
  'This is a fresh session, with no memory of the build. The reviewer wrote findings.md: read it, done-when.md, plan.md if there is one, ' +
  'and the diff against the base commit first. Fix each open finding, or say in findings.md why you disagree. Only a reviewer clears a finding.';

/** What Bring up to date's step is told: the app has already started the merge it is to finish. */
export function updateMessage(trunk: string): string {
  return (
    `The PR conflicts with ${trunk}. The app has fetched ${trunk} and started merging the fetched ${trunk} into this branch ` +
    '(git status shows it). Settle the conflicts, run the checks and commit the merge. The app pushes the branch once the merge is committed.'
  );
}

/** Why "It is merged" is refused on a PR that conflicts. */
export function conflictRefusal(job: Job): string {
  return `the PR conflicts with ${job.baseBranch}: Bring up to date first`;
}

function stepEnded(job: Job, step: StepName, outcome: StepOutcome, at: string): Transition {
  if (outcome.kind === 'failed') {
    const stopped = stop(job, `${step} failed: ${outcome.reason}`);
    if (!outcome.signIn) return stopped;
    // The hold sits beside the stop: the card shows the sign-in, and the step carries on once the tool is signed in.
    return ok(withHold(stopped.job, outcome.signIn), [notify(job, `${step} stopped: ${signInLine(outcome.signIn)}`)]);
  }
  if (outcome.kind === 'question') return wait(job, { kind: 'question', text: outcome.text });

  const check = outcome.check;
  // A step that asked for live data ends here, whatever else it wrote: the card comes first, and the step's own checks
  // run when it ends again. A refused request stops the step; Resume tells it why, and the file goes so it isn't read again.
  if (check.dataRequest) {
    if ('refused' in check.dataRequest) {
      const stopped = stop(job, `${step}'s data request was refused: ${check.dataRequest.refused.join('; ')}`);
      return { ...stopped, effects: [{ type: 'DropDataRequest' }, ...stopped.effects] };
    }
    const { kind, database, why, sql } = check.dataRequest.ok;
    return wait(job, { kind: 'data-request', request: kind, database, why, sql });
  }
  switch (step) {
    case 'understand': {
      // stop.md is the engineer saying stop (or "not this repo"): the only bare end. A non-code ticket is an Answer, a too
      // big one a hand-off card for Nick to answer: each a result the job shows, or a question.
      if (check.stopReason) return close(job, `understand stopped it: ${check.stopReason}`, at);
      // A triage ends with exactly one verdict.md and nothing else: it changes no code, drafts no Jira write and sends nothing.
      if (job.kind === 'triage') return triaged(job, check, at);
      // An answer whose finding lists questions for Nick doesn't end: it asks them, one at a time, and ends once they are answered.
      if (check.finding) {
        const questions = check.questions ?? [];
        return questions.length > 0 ? askQuestions(job, check.finding.summary, asked(questions), at) : answered(job, check.finding.summary, at);
      }
      // A hand-off is a question, never an end: the card asks Nick, and only Hand off ends the job.
      // A bypass project carries on past it once; a second hand-off from the rerun raises the card, so it can't loop.
      if (check.handoff) {
        const w: SizeLimitWait = { kind: 'size-limit', after: 'understand', breaches: [], reason: check.handoff };
        const carriedBefore = (job.sizeOverrides ?? []).some((o) => o.after === 'understand');
        return job.sizeBypass === true && !carriedBefore ? carryOn(job, w, bypassBy(job), at) : wait(job, w);
      }
      if (job.kind === 'investigate') {
        if (check.foundRepo) return wait(job, { kind: 'repo-found', ...check.foundRepo });
        return stop(job, 'the investigation ended without found.md, finding.md, handoff.md, stop.md or a question');
      }
      if (check.briefExists !== true) return stop(job, 'understand ended without writing brief.md');
      // A `## Repos` that can't be used (a repo ARIADNE doesn't know, a loop) stops the step naming why; Resume tells it.
      if (check.reposError) return stop(job, check.reposError);
      // The brief says which of the three it is: an answer or a hand off needs its file, or the job would end with nothing.
      if (check.triage?.outcome === 'answer') return stop(job, 'brief.md says Outcome: answer, but understand wrote no finding.md');
      if (check.triage?.outcome === 'handoff') return stop(job, 'brief.md says Outcome: handoff, but understand wrote no handoff.md');
      if (check.doneWhenExists !== true) return stop(job, 'understand ended without writing done-when.md');
      if (check.visibleChange === undefined || check.visibleChange === null) {
        return stop(job, 'brief.md does not say whether someone will see the change');
      }
      // A title is set once: a ticket job's came from its ticket, and understand never replaces it.
      job = {
        ...job,
        visibleChange: check.visibleChange,
        triage: check.triage ?? job.triage ?? null,
        planSize: planSizeOf(check.size) ?? job.planSize ?? null,
        title: job.title ?? (check.title || null),
        summary: job.summary ?? (check.summary || null),
      };
      // A job across repos always plans, whatever the brief says is visible: the plan states the merge order and each contract,
      // which the engineer approves (D41). A single-repo job plans only for a change someone will see, as before.
      if (check.visibleChange || extrasOf(job).length > 0) return runStep(job, 'plan', resumeOrNew(job.sessions.author), null, at);
      // No plan step: the brief's own file list is held to the limits before the build starts.
      return sizeCheck(job, check.size, 'plan', true, at) ?? startBuild(job, at);
    }

    case 'plan':
      if (check.planExists !== true) return stop(job, 'plan ended without writing plan.md');
      // A job across repos: the order the owner fixed can't put the repo whose deploy restarts ARIADNE before another (D41, MR7).
      if (check.orderProblem) return stop(job, check.orderProblem);
      // The plan's file list is shown on the plan card, and held to the limits before anyone is asked to approve it. So is the
      // tier the plan expects: recorded for the card, and for the record. The changed files decide it, after the build.
      job = withProposal({ ...job, planSize: planSizeOf(check.size) ?? job.planSize ?? null }, check.proposedRisk);
      return sizeCheck(job, check.size, 'plan', true, at) ?? wait(job, { kind: 'approve-plan' });

    case 'plan-phase':
      if (check.planExists !== true) return stop(job, 'plan-phase ended without writing plan.md');
      // Resume tells the step why, as after any stop, so it can fix plan.md; or Nick cancels.
      if (check.phasePlanError) return stop(job, `plan.md can't be added to the project: ${check.phasePlanError}`);
      return wait(job, { kind: 'approve-phase', state: 'asking', error: null });

    case 'build':
      if (check.hasChanges !== true) return stop(job, check.sizeStop === true ? SIZE_STOP_REASON : 'build ended with no change to the code');
      // No Done-when report, no review: a build that can't say what it delivered is held here, with that reason, never passed through.
      if (check.delivery && 'error' in check.delivery) return stop(job, check.delivery.error);
      job = withDelivery(withRepoTests(job, check.repoTests), check.delivery, at);
      // The tier is decided from the changed files before anything else looks at the job, so the size card and the review
      // both see it. It changes the review's model row and nothing else: no card, step or merge depends on it.
      job = withDecision(job, check.risk, 'build', at);
      // The tripwire: a diff past a limit stops the job here, before review, whoever the builder is.
      return sizeCheck(job, check.size, 'build', false, at) ?? runStep({ ...job, reviewPasses: job.reviewPasses + 1 }, 'review', { mode: 'new' }, null, at);

    case 'fix': {
      // A fix may update the report (an item the review found unmet is now met); one it wrote badly is held like a missing one.
      if (check.delivery && 'error' in check.delivery) return stop(job, check.delivery.error);
      // The fix may have touched more (or fewer) files: the whole diff is read again.
      job = withDelivery(withRepoTests(bumped(withDecision(job, check.risk, 'fix', at), 'fixRounds'), check.repoTests), check.delivery, at);
      const tripped = sizeCheck(job, check.size, 'fix', false, at);
      if (tripped) return tripped;
      // A lean job has no recheck (D58): the fix's own tests are its evidence, and the PR is Nick's to read.
      if (leanOf(job)) return wait(moveStage({ ...job, reviewPasses: job.reviewPasses + 1 }, 'pr', at), { kind: 'open-pr' });
      return runStep({ ...job, reviewPasses: job.reviewPasses + 1 }, 'recheck', { mode: 'new' }, null, at);
    }

    case 'review':
    case 'recheck': {
      if (check.findingsExists !== true) return stop(job, `${step} ended without writing findings.md`);
      // A job across repos: the contract check is required, and a mismatch is a finding for the repo at fault (D41, MR6).
      if (check.contract?.problem) return stop(job, `${step}: ${check.contract.problem}`);
      const open = check.openFindings;
      if (open === undefined || open === null || open < 0) {
        return stop(job, 'findings.md does not give a count of open findings');
      }
      // The review's findings are what the tier's record counts as raised (a recheck's open ones are the same findings again).
      if (step === 'review') job = bumped(job, 'findings', open);
      if (open === 0) return wait(moveStage(job, 'pr', at), { kind: 'open-pr' });
      // A fresh session: resuming the build's would re-read its whole history on every fix turn.
      if (step === 'review') return runStep(job, 'fix', { mode: 'new' }, FIX_MESSAGE, at);
      return wait(job, { kind: 'findings-remain', openFindings: open, ...(check.findingsText ? { findingsText: cutFindings(check.findingsText) } : {}) });
    }

    case 'open-pr': {
      // A job across repos has one PR per repo, each recorded as it was made (RepoPrOpened): the step ended only if every repo has one.
      if (extrasOf(job).length > 0) {
        const primaryUrl = check.prUrl || job.prUrl;
        if (!primaryUrl) return stop(job, 'open-pr ended without a PR link for the primary repo');
        const missing = extrasOf(job).find((x) => !x.pr?.url);
        if (missing) return stop(job, `open-pr ended without a PR link for ${missing.name}`);
        const urls = [primaryUrl, ...extrasOf(job).map((x) => x.pr?.url as string)];
        const drafted = [check.prDraft ?? job.prDraft ?? null, ...extrasOf(job).map((x) => x.pr?.prDraft ?? null)].some((d) => d !== null);
        return withJira(
          ok({ ...job, step: null, prUrl: primaryUrl, prOpenedAt: job.prOpenedAt ?? at, prDraft: check.prDraft ?? job.prDraft ?? null }, [
            notify(job, drafted ? `branches pushed: ${urls.length} PRs to make or open, see the card: ${urls.join(', ')}` : `${urls.length} PRs opened: ${urls.join(', ')}`),
          ]),
          'pr',
        );
      }
      if (!check.prUrl) return stop(job, 'open-pr ended without a PR link');
      return withJira(
        ok({ ...job, step: null, prUrl: check.prUrl, prOpenedAt: at, prDraft: check.prDraft ?? null }, [
          notify(job, check.prDraft ? `branch pushed: make the PR at ${check.prUrl}` : `PR opened: ${check.prUrl}`),
        ]),
        'pr',
      );
    }

    case 'check-pr': {
      if (check.branchPushed === undefined) return stop(job, 'check-pr ended without saying whether the branch is pushed');
      const prUrl = check.prUrl ?? null;
      // A job across repos: each extra repo was checked too. Nothing pushed or open anywhere starts the PRs; else Nick sees what was found.
      if (extrasOf(job).length > 0) {
        const repos = check.repoChecks ?? [];
        if (prUrl === null && !check.branchPushed && repos.every((r) => r.prUrl === null && !r.branchPushed)) return startOpenPr(job, true, at);
        return wait(job, { kind: 'pr-found', prUrl, branchPushed: check.branchPushed, repos });
      }
      if (prUrl === null && !check.branchPushed) return startOpenPr(job, true, at);
      return wait(job, { kind: 'pr-found', prUrl, branchPushed: check.branchPushed });
    }

    case 'update': {
      // A job across repos updates one repo's PR: the extra named on the job, or the primary's (D41, MR7).
      const repo = job.updateRepo ?? null;
      const base = baseOf(job, repo);
      // The app pushes only a finished merge, so a step that ended short of one leaves the PR as it was.
      if (check.mergeDone !== true) {
        return stop(job, `the update ended without finishing the merge with ${base}: nothing was pushed`);
      }
      if (check.pushed !== true) return stop(job, `the merge with ${base} is committed but was not pushed`);
      // Back to the open PR (the update ran in Building), read again: the host has to see the pushed branch before it
      // says it can merge.
      const done = repo === null ? { ...moveStage(job, 'pr', at), step: null, stepSessionId: null, prMerge: null } : withExtraPr({ ...moveStage(withoutUpdateRepo(job), 'pr', at), step: null, stepSessionId: null }, repo, { merge: null });
      return ok(withoutUpdateRepo(done), [
        notify(job, repo === null ? `brought up to date with ${base} and pushed` : `${repo} brought up to date with ${base} and pushed`),
        repo === null ? { type: 'ReadPrMerge' } : { type: 'ReadPrMerge', repo },
      ]);
    }

    case 'leave-update': {
      const repo = job.updateRepo ?? null;
      const base = baseOf(job, repo);
      // The PR stays as it was: still conflicting, so it is read again.
      return ok(withoutUpdateRepo({ ...job, step: null, stepSessionId: null }), [
        notify(job, repo === null ? `left as it was: the merge with ${base} is undone in the worktree, and nothing was pushed` : `${repo} left as it was: the merge with ${base} is undone in its worktree, and nothing was pushed`),
        repo === null ? { type: 'ReadPrMerge' } : { type: 'ReadPrMerge', repo },
      ]);
    }
  }
}

/** The job with no `updateRepo` key at all (a single-repo job's JSON never has one), the same object when there is none. */
function withoutUpdateRepo(job: Job): Job {
  if (job.updateRepo === undefined) return job;
  const { updateRepo: _gone, ...rest } = job;
  return rest;
}

/**
 * The job with the Done-when report a build or fix ended with (a new report replaces the old and clears nothing else: a decision
 * is only ever made once the job is at its PR). A check that gave none (a fix that left the earlier report alone, or a check
 * made before delivery accounting) leaves the job exactly as it was, so a fully met or unreported job gains no key.
 */
function withDelivery(job: Job, read: DeliveryRead | null | undefined, at: string): Job {
  return read && 'ok' in read ? { ...job, delivery: { ...read.ok, at } } : job;
}

/** A multi-repo job's repos and test commands as the build or fix left them; a single-repo job has none, and is left exactly as it was. */
function withRepoTests(job: Job, repoTests: RepoTests[] | null | undefined): Job {
  return repoTests && repoTests.length > 0 ? { ...job, repoTests } : job;
}

/** The plan card's measure: the file list's count with the limits it was held to; null when the step gave no list. */
function planSizeOf(size: StepCheck['size']): PlanSize | null {
  if (!size) return null;
  if (size.job) return { measure: jobTotalMeasure(size.job), limits: { files: size.job.limits.files, lines: size.job.limits.lines }, job: size.job };
  return { measure: size.measure, limits: { files: size.limits.files, lines: size.limits.lines } };
}

/**
 * Holds the work to the size limits, less any Nick carried on past: the size card when it is over, else null. The
 * measure is the runner's (a diff, or a file list), never the agent's word. `estimated`: the measure is a plan's.
 */
function sizeCheck(job: Job, size: StepCheck['size'], after: 'plan' | 'build' | 'fix', estimated: boolean, at: string): Transition | null {
  if (!size) return null;
  // A multi-repo job is held repo by repo and as a whole; what was carried on past lifts the same limit in the same place only.
  const past = (job.sizeOverrides ?? []).flatMap((o) => o.breaches);
  const breaches: Breach[] = size.job
    ? jobBreachesOf(size.job, after === 'fix' ? jobLiftedAfterFix(past, size.job) : past)
    : breachesOf(size.measure, size.limits, after === 'fix' ? liftedAfterFix(job, size.measure) : liftedLimits(job));
  if (breaches.length === 0) return null;
  const w: SizeLimitWait = { kind: 'size-limit', after, breaches, ...(estimated ? { estimated: true } : {}) };
  // A job of a bypass project carries on past it, each breach recorded, as if Nick had pressed Carry on.
  return job.sizeBypass === true ? carryOn(job, w, bypassBy(job), at) : wait(job, w);
}

/**
 * The limits still lifted after a fix. A files or lines limit the engineer carried on past stays lifted only while the
 * diff is at most `ceilingOf` the largest measure he saw for it (`GROWTH_MARGIN`); past that the ordinary breach shows
 * and he is asked again. The never-small and other-repo kinds, which have no size, stay lifted as they were.
 */
function liftedAfterFix(job: Job, measure: SizeMeasure): LimitKind[] {
  return liftedLimits(job).filter((kind) => {
    if (kind !== 'files' && kind !== 'lines') return true;
    const seen = (job.sizeOverrides ?? []).flatMap((o) => o.breaches.filter((b) => b.limit === kind).map((b) => b.measure));
    const now = kind === 'files' ? measure.files : measure.lines;
    return seen.length === 0 || now === null || now <= ceilingOf(Math.max(...seen));
  });
}

/** Who a bypass is recorded as: the project, never a person. */
function bypassBy(job: Job): string {
  return `project ${job.project?.project ?? ''}`.trim();
}

/**
 * Carries on past a size-limit card (Nick's Carry on, or a bypass project's flag): records who and what on `sizeOverrides`
 * (the breaches lift those limits for the job), then runs the step after. The model, effort and Hard flag are left as
 * they were.
 */
function carryOn(job: Job, w: SizeLimitWait, by: string, at: string): Transition {
  const override: SizeOverride = { at, by, after: w.after, breaches: w.breaches, ...(w.reason ? { reason: w.reason } : {}) };
  const carried: Job = { ...job, waiting: null, sizeOverrides: [...(job.sizeOverrides ?? []), override] };
  const said = notify(job, `carried on past ${sizeWhyLine(w.breaches, w.estimated === true, w.reason)}: ${by}`);
  // Understand's own hand-off: no brief exists yet, so it runs again on its session, told to carry on.
  if (w.after === 'understand') {
    const t = runStep(carried, 'understand', resumeOrNew(job.sessions.author), carryOnMessage(w.reason), at);
    return { ...t, effects: [said, { type: 'DropHandoff' }, ...t.effects] };
  }
  // Back to where the check stopped it: the build, the plan's gate, the review or the re-check.
  const next =
    job.step === 'understand'
      ? startBuild(carried, at)
      : job.step === 'plan'
        ? wait(carried, { kind: 'approve-plan' })
        : job.step === 'build'
          ? runStep({ ...carried, reviewPasses: carried.reviewPasses + 1 }, 'review', { mode: 'new' }, null, at)
          : runStep({ ...carried, reviewPasses: carried.reviewPasses + 1 }, 'recheck', { mode: 'new' }, null, at);
  return { ...next, effects: [said, ...next.effects] };
}

/**
 * The job ends with an outcome that isn't a merge or a cancel: in Done with `closed` null, its worktree and branch kept
 * (nothing is removed; Clear does that later, and the branch stays in the repo). The job's open Jira proposals stay for
 * Nick to answer.
 */
function endAs(job: Job, outcome: JobOutcome, at: string): Transition {
  const ended: Job = {
    ...moveStage(job, 'done', at),
    step: null,
    running: false,
    waiting: null,
    approvals: [],
    stopped: null,
    prMerge: null,
    mergeWhenReady: null,
    signIn: [],
    outcome,
  };
  if (outcome.kind === 'verdict') return ok(ended, [notify(job, `${verdictLead(outcome.verdict)}: ${outcome.verdict.nextStep}`)]);
  const lead = outcome.kind === 'handoff' ? 'handed off' : outcome.approvedAt !== undefined ? 'answered and approved' : 'answered';
  return ok(ended, [notify(job, `${lead}: ${outcome.summary}`)]);
}

/**
 * A triage's understand ended: exactly one of verdict.md, finding.md, handoff.md or found.md may exist, and verdict.md must read.
 * A usable verdict ends the job in Done (not closed, never merged) with the verdict as its outcome. A triage never claims its
 * ticket (SlotGranted proposes no claim); its one Jira write is the verdict, drafted as an ND comment or an NT internal note
 * on a card the owner approves (the `verdict` moment: no assign, transition or Worked on by Labs). Anything else stops the job
 * saying why, and Resume tells the step.
 */
function triaged(job: Job, check: StepCheck, at: string): Transition {
  const extra = [check.finding ? 'finding.md' : null, check.handoff ? 'handoff.md' : null, check.foundRepo ? 'found.md' : null].filter((f): f is string => f !== null);
  if (check.verdict && extra.length > 0) return stop(job, `triage must end with exactly one verdict.md (it also wrote ${extra.join(' and ')})`);
  if (!check.verdict) {
    return stop(job, extra.length > 0 ? `the triage wrote ${extra.join(' and ')} instead of verdict.md: a triage ends with exactly one verdict.md` : 'the triage ended without verdict.md');
  }
  if ('error' in check.verdict) return stop(job, check.verdict.error);
  const verdict = check.verdict.ok;
  const done = endAs(job, { kind: 'verdict', at, summary: verdict.summary, verdict }, at);
  // A bulk run's triage drafts no Jira card here (nothing is read or drafted while its run goes): Approve on the run's review
  // list drafts it afterwards (`TriageVerdictApproved`), still a card Nick approves on its own.
  const ended = job.bulk === true ? done : withJira(done, 'verdict');
  // A single ticket's code fix carries on into a build (24 Dec 2026): the runner finds the repo. A bulk triage never does.
  return triageCarriesOn(ended.job) ? { ...ended, effects: [...ended.effects, { type: 'StartFromTriage' }] } : ended;
}

/** A non-code ticket's finding: the job ends Answered, and a ticket job drafts its Jira writes (the finding as a comment). */
function answered(job: Job, summary: string, at: string): Transition {
  return withJira(endAs(job, { kind: 'answer', at, summary }, at), 'finding');
}

/**
 * Every question of the finding has Nick's answer: the job ends answered and approved. Its Jira writes are the same as for
 * any answer (an editable comment card, written only when approved on its own card): answering a question writes nothing.
 */
function approvedAnswer(job: Job, summary: string, at: string): Transition {
  return withJira(endAs(job, { kind: 'answer', at, summary, approvedAt: at }, at), 'finding');
}

/** The finding lists questions for Nick: the job waits on the first, never ends. Nothing is answered until he does. */
function askQuestions(job: Job, summary: string, questions: FindingQuestion[], at: string): Transition {
  const asking: Job = { ...moveStage(job, 'understanding', at), outcome: null, questions };
  return wait(asking, { kind: 'finding-questions', summary });
}

/** The most of an answer the machine keeps. */
const ANSWER_MAX = 4000;

/** Too big for ARIADNE: the job ends handed off, and the app commits any work and records the branch (HandOff, HandedOff). */
function handOff(job: Job, summary: string, limit: string, at: string): Transition {
  const t = endAs(job, { kind: 'handoff', at, summary, limit, branch: null }, at);
  return { ...t, effects: [{ type: 'HandOff' }, ...t.effects] };
}

/** Why no step may start: Claude is revising a draft in the author session, which a step would resume alongside it. */
export const REVISING_REFUSAL = 'Claude is revising a Jira draft: wait for it to finish, then try again';

function runStep(job: Job, step: ClaudeStep, session: SessionPlan, message: string | null, at: string): Transition {
  if (job.jiraWrites.some(revisingOf)) return reject(job, REVISING_REFUSAL);
  const next: Job = {
    // A step starting settles a hold on its stop (claude's or gh's); a twg hold sits on a Jira write, and stays.
    ...moveStage(clearHold(job, 'claude', 'gh'), stageOf(step), at),
    step,
    running: true,
    stepSessionId: session.mode === 'resume' ? session.sessionId : null,
    waiting: null,
    stopped: null,
  };
  return ok(next, [{ type: 'RunStep', step, session, message }]);
}

function startOpenPr(job: Job, pushBranch: boolean, at: string): Transition {
  return startAppStep(job, 'open-pr', { type: 'OpenPr', pushBranch, openFindings: job.acceptedOpenFindings }, at);
}

function startCheckPr(job: Job, at: string): Transition {
  return startAppStep(job, 'check-pr', { type: 'CheckPr' }, at);
}

function startAppStep(job: Job, step: AppStep, effect: Effect, at: string): Transition {
  const next: Job = {
    ...moveStage(clearHold(job, 'claude', 'gh'), 'pr', at),
    step,
    running: true,
    stepSessionId: null,
    waiting: null,
    stopped: null,
  };
  return ok(next, [effect]);
}

function wait(job: Job, waiting: Wait): Transition {
  return ok({ ...job, running: false, waiting }, [notify(job, `waits on you: ${describeWait(waiting)}`)]);
}

function stop(job: Job, reason: string): Transition {
  return ok({ ...job, running: false, approvals: [], waiting: null, stopped: { reason } }, [
    notify(job, `stopped: ${reason}`),
  ]);
}

function close(job: Job, reason: string, at: string): Transition {
  const closed: Job = {
    ...moveStage(job, 'done', at),
    step: null,
    running: false,
    waiting: null,
    approvals: [],
    stopped: null,
    prMerge: null,
    mergeWhenReady: null,
    ...((job.chain ?? null) !== null ? { chain: null } : {}),
    signIn: [],
    closed: { reason },
    // A write already going finishes; nothing more is written for a job that has ended without a merge.
    jiraWrites: job.jiraWrites.map((w) => (w.state === 'proposed' || w.state === 'failed' ? { ...w, state: 'skipped', result: `not made: ${reason}` } : w)),
  };
  return ok(closed, [{ type: 'CloseJob', approvals: job.approvals.map((a) => a.id) }, notify(job, `ended: ${reason}`)]);
}

/** What Clear asks before it clears a done job whose PR the app's record says is still open. */
export const PR_OPEN_QUESTION = 'its PR is still open: clear anyway?';

/** A done job clears itself once it has been in Done longer than this. */
export const AUTO_CLEAR_MS = 7 * 24 * 60 * 60 * 1000;

/** Why a job can't be cleared, by Nick or by the app, or null. The open PR is checked by each event apart. */
function clearRefusal(job: Job): string | null {
  if (job.stage !== 'done') return 'only a done job can be cleared';
  if (job.cleared !== null) return 'it is already cleared';
  if (job.waiting?.kind === 'triage-repo') return 'it still waits on you: choose the repo for its code fix, or Not now';
  // A Partial job's gap is a record Nick must answer (Add follow-up or Accept as complete); clearing would hide it for good.
  if (partialHeld(job)) return 'it still waits on you: it is Partial, so add a follow-up or accept it as complete first';
  // A merged job's Jira writes land in Done with it. Clearing would hide them for good, so they come first.
  if (job.jiraWrites.some((w) => w.state !== 'done' && w.state !== 'skipped')) return 'it still waits on you: answer its Jira writes first';
  // Likewise its deploy: the card, a run still going, or a failed run to retry.
  const deploy = job.deploy?.state;
  if (deploy === 'running') return 'its deploy is running: clear it once that ends';
  if (deploy === 'asking' || deploy === 'failed') return 'it still waits on you: answer its deploy first';
  return null;
}

/** Clears a done job from the board. Its stage, PR link, Jira writes and the rest of its record stay as they are. */
function clear(job: Job, auto: boolean, at: string): Transition {
  // Clearing by hand drops a mirror's card with the rest: the job is off the board.
  return ok({ ...job, cleared: { at, auto }, ...(mirrorIssuesOf(job).length > 0 ? { mirrorIssues: [] } : {}) }, [
    { type: 'RemoveWorktrees' },
    notify(job, auto ? 'cleared from the board after 7 days in Done' : 'cleared from the board'),
  ]);
}

function moveStage(job: Job, stage: Stage, at: string): Job {
  return job.stage === stage ? job : { ...job, stage, stageSince: at };
}

function resumeOrNew(sessionId: string | null): SessionPlan {
  return sessionId === null ? { mode: 'new' } : { mode: 'resume', sessionId };
}

export function describeWait(waiting: Wait): string {
  switch (waiting.kind) {
    case 'question':
      return waiting.text;
    case 'finding-questions':
      return 'its finding has questions for you: answer each, and the job is done';
    case 'approve-plan':
      return 'approve the plan';
    case 'open-pr':
      return 'review passed: open the PR?';
    case 'findings-remain':
      return `${stillOpenLine(waiting.openFindings)}: fix again, or open the PR anyway?`;
    case 'pr-found':
      return waiting.prUrl !== null
        ? `a PR is already open (${waiting.prUrl}): carry on with it, or start again?`
        : 'the branch is already pushed: carry on and open the PR from it, or start again?';
    case 'claim-first':
      return 'make or skip the claim writes to Jira, then the build starts';
    case 'repo-found':
      return `it's in ${waiting.repo}: start there?`;
    case 'triage-repo':
      return 'which repo for the code fix?';
    case 'create-remote':
      if (waiting.state === 'creating') return `making ${waiting.owner}/${waiting.name} on ${hostName(waiting.host)}`;
      return waiting.state === 'failed'
        ? `${createRemoteQuestion(waiting)} The last try failed: ${waiting.error ?? 'no reason given'}`
        : createRemoteQuestion(waiting);
    case 'size-limit':
      return `too big for ARIADNE after ${waiting.after}: ${sizeWhyLine(waiting.breaches, waiting.estimated === true, waiting.reason)}: hand off, or carry on?`;
    case 'data-request':
      return `${dataWaitLine(waiting)}, then paste the result`;
    case 'budget':
      return `${budgetLine(waiting)}: continue (+${limitWords(waiting.limit, waiting.raiseBy)}), or stop?`;
    case 'approve-phase':
      if (waiting.state === 'adding') return 'adding the phase to the project';
      return waiting.state === 'failed'
        ? `adding the phase failed: ${waiting.error ?? 'no reason given'}. Approve to try again, or send it back`
        : 'approve the phase plan';
  }
}

function notify(job: Job, text: string): Effect {
  return { type: 'Notify', text: `${job.ticketKey ?? job.request.slice(0, 40)}: ${text}` };
}

function ok(job: Job, effects: Effect[] = []): Transition {
  return { job, effects, rejected: null };
}

function reject(job: Job, reason: string): Transition {
  return { job, effects: [], rejected: reason };
}
