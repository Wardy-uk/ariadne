import { describe, expect, it } from 'vitest';
import { prViewOf } from '../../src/app/board.js';
import {
  type CreateRemoteWait,
  type Deploy,
  type JiraWrite,
  type Job,
  type StepName,
  type Wait,
  conflictOf,
  createJob,
  deployQuestion,
  prStillOpen,
  restartHeld,
  stageOf,
  waitsOnYou,
} from '../../src/core/job.js';
import type { DraftWrite } from '../../src/core/jira.js';
import {
  AUTO_CLEAR_MS,
  DEPLOY_INTERRUPTED,
  type Effect,
  type JobEvent,
  FIX_MESSAGE,
  OPENING_PR_REFUSAL,
  PR_OPEN_QUESTION,
  STOPPED_FOR_RESTART,
  describeWait,
  noRecipe,
  SHIPS_IN_NEXT_RELEASE,
  transition,
  updateMessage,
} from '../../src/core/machine.js';
import { DEFAULT_SLOTS, jobsToStart } from '../../src/core/scheduler.js';

const T0 = '2026-12-11T09:00:00.000Z';
const T1 = '2026-12-11T09:05:00.000Z';

function newJob(overrides: Partial<Parameters<typeof createJob>[0]> = {}, at = T0): Job {
  return createJob({ id: 'job-1', request: 'Read ND-123 and fix it', kind: 'ticket', ticketKey: 'ND-123', repoPath: 'C:/repo', baseBranch: 'main', ...overrides }, at);
}

/** Applies events in order; fails the test if any is rejected. Returns the job and the last effects. */
function drive(job: Job, ...events: JobEvent[]): { job: Job; effects: Effect[] } {
  let effects: Effect[] = [];
  for (const event of events) {
    const t = transition(job, event, T1);
    expect(t.rejected, `${event.type} was rejected`).toBeNull();
    job = t.job;
    effects = t.effects;
  }
  return { job, effects };
}

const finished = (step: string, check: object = {}): JobEvent =>
  ({ type: 'StepEnded', step, outcome: { kind: 'finished', check } }) as JobEvent;
const started = (step: string, sessionId: string): JobEvent => ({ type: 'SessionStarted', step, sessionId }) as JobEvent;

// The claim's Jira read, drafting nothing: the build waits for the claim, so the runs up to it settle the claim first.
const claimed: JobEvent = { type: 'JiraWritesProposed', moment: 'claim', writes: [] };

// Common runs up to a point.
const understoodInvisible = [
  { type: 'SlotGranted' },
  claimed,
  started('understand', 'A'),
  finished('understand', { briefExists: true, doneWhenExists: true, visibleChange: false }),
] as JobEvent[];
const built = [...understoodInvisible, started('build', 'B'), finished('build', { hasChanges: true })];
const reviewedWithFindings = [...built, started('review', 'C'), finished('review', { findingsExists: true, openFindings: 2 })];
const fixed = [...reviewedWithFindings, started('fix', 'F'), finished('fix')];

describe('friction notes', () => {
  it("StepEnded keeps the step's note on the job whatever the outcome, and no note adds nothing", () => {
    const { job } = drive(
      newJob({ kind: 'build', ticketKey: null }),
      { type: 'SlotGranted' },
      started('understand', 'A'),
      { type: 'StepEnded', step: 'understand', outcome: { kind: 'finished', check: { briefExists: true, doneWhenExists: true, visibleChange: false } }, friction: 'none' },
      started('build', 'B'),
      { type: 'StepEnded', step: 'build', outcome: { kind: 'failed', reason: 'crashed' }, friction: 'kept hitting a card for npm run build' },
    );
    expect(job.friction).toEqual([
      { step: 'understand', note: 'none' },
      { step: 'build', note: 'kept hitting a card for npm run build' },
    ]);
    expect(drive(newJob({ kind: 'build', ticketKey: null }), { type: 'SlotGranted' }, started('understand', 'A'), finished('understand', {})).job.friction).toBeUndefined();
  });
});

describe('starting', () => {
  it('a new job is queued and waits on nobody', () => {
    const job = newJob();
    expect(job.stage).toBe('queued');
    expect(waitsOnYou(job)).toBe(false);
  });

  it('a slot starts the understand step in a new session, and a ticket job reads its ticket for the claim writes', () => {
    const { job, effects } = drive(newJob(), { type: 'SlotGranted' });
    expect(job.stage).toBe('understanding');
    expect(job.running).toBe(true);
    expect(effects).toEqual([
      { type: 'RunStep', step: 'understand', session: { mode: 'new' }, message: null },
      { type: 'ProposeJira', moment: 'claim' },
    ]);
    const build = drive(newJob({ kind: 'build', ticketKey: null }), { type: 'SlotGranted' });
    expect(build.effects.map((e) => e.type)).toEqual(['RunStep']);
  });

  it('records the session id and the author session when it starts', () => {
    const { job } = drive(newJob(), { type: 'SlotGranted' }, started('understand', 'A'));
    expect(job.stepSessionId).toBe('A');
    expect(job.sessions.author).toBe('A');
  });

  it('records the stage change time', () => {
    const { job } = drive(newJob(), { type: 'SlotGranted' });
    expect(job.stageSince).toBe(T1);
  });
});

describe('understand', () => {
  it('goes straight to build in a new session when nobody will see the change', () => {
    const { job, effects } = drive(newJob(), ...understoodInvisible);
    expect(job.stage).toBe('building');
    expect(job.visibleChange).toBe(false);
    expect(effects).toEqual([{ type: 'RunStep', step: 'build', session: { mode: 'new' }, message: null }]);
  });

  it('goes to plan in the author session when someone will see the change', () => {
    const { job, effects } = drive(newJob(), { type: 'SlotGranted' }, started('understand', 'A'),
      finished('understand', { briefExists: true, doneWhenExists: true, visibleChange: true }));
    expect(job.stage).toBe('plan');
    expect(effects).toEqual([{ type: 'RunStep', step: 'plan', session: { mode: 'resume', sessionId: 'A' }, message: null }]);
  });

  it("takes a free-text job's title and summary from the brief, once", () => {
    const brief = { briefExists: true, doneWhenExists: true, visibleChange: false, title: 'Short card titles', summary: 'Cards show a short title' };
    const { job } = drive(newJob({ kind: 'build', ticketKey: null, request: 'x '.repeat(300) }), { type: 'SlotGranted' }, started('understand', 'A'), finished('understand', brief));
    expect(job.title).toBe('Short card titles');
    expect(job.summary).toBe('Cards show a short title');
  });

  it("keeps a ticket job's title from its ticket, and carries on without a title line", () => {
    const brief = { briefExists: true, doneWhenExists: true, visibleChange: false, title: 'Something else', summary: 'Other words' };
    const ticket = drive(newJob({ title: 'ND-123 · Export fails', summary: 'Export fails' }), ...understoodInvisible.slice(0, 3), finished('understand', brief));
    expect([ticket.job.title, ticket.job.summary]).toEqual(['ND-123 · Export fails', 'Export fails']);
    const untitled = drive(newJob({ kind: 'build', ticketKey: null }), ...understoodInvisible.filter((e) => e !== claimed));
    expect(untitled.job.stage).toBe('building');
    expect(untitled.job.title).toBeNull();
  });

  it('stops with a reason when brief.md is missing', () => {
    const { job } = drive(newJob(), { type: 'SlotGranted' }, started('understand', 'A'), finished('understand', { briefExists: false }));
    expect(job.stopped?.reason).toBe('understand ended without writing brief.md');
    expect(job.running).toBe(false);
  });

  it('stops with a reason when brief.md does not say whether the change is visible', () => {
    const { job } = drive(newJob(), { type: 'SlotGranted' }, started('understand', 'A'),
      finished('understand', { briefExists: true, doneWhenExists: true, visibleChange: null }));
    expect(job.stopped?.reason).toBe('brief.md does not say whether someone will see the change');
  });
});

describe('plan gate', () => {
  const planned = [
    { type: 'SlotGranted' },
    claimed,
    started('understand', 'A'),
    finished('understand', { briefExists: true, doneWhenExists: true, visibleChange: true }),
    started('plan', 'A'),
    finished('plan', { planExists: true }),
  ] as JobEvent[];

  it("a project's job, keep going's or Nick's, stops at the plan gate as any job does", () => {
    const linked = newJob({ kind: 'build', ticketKey: null, project: { project: 'Test', plannedId: 'A' } });
    const { job } = drive(linked, ...planned.filter((e) => e !== claimed));
    expect(job.waiting).toEqual({ kind: 'approve-plan' });
    expect(waitsOnYou(job)).toBe(true);
    expect(job.project).toEqual({ project: 'Test', plannedId: 'A' });
    // And at the PR: it waits on Nick to open it.
    const built = drive(job, { type: 'PlanApproved' }, started('build', 'B'), finished('build', { hasChanges: true }),
      started('review', 'C'), finished('review', { findingsExists: true, openFindings: 0 }));
    expect(built.job.waiting).toEqual({ kind: 'open-pr' });
  });

  it('waits on Nick to approve the plan', () => {
    const { job, effects } = drive(newJob(), ...planned);
    expect(job.waiting).toEqual({ kind: 'approve-plan' });
    expect(job.running).toBe(false);
    expect(waitsOnYou(job)).toBe(true);
    expect(effects[0]?.type).toBe('Notify');
  });

  it('builds in a new session once approved', () => {
    const { job, effects } = drive(newJob(), ...planned, { type: 'PlanApproved' });
    expect(job.stage).toBe('building');
    expect(job.waiting).toBeNull();
    expect(effects).toEqual([{ type: 'RunStep', step: 'build', session: { mode: 'new' }, message: null }]);
  });

  it('sends feedback back to the author session when rejected', () => {
    const { job, effects } = drive(newJob(), ...planned, { type: 'PlanRejected', feedback: 'smaller, please' });
    expect(job.stage).toBe('plan');
    expect(effects).toEqual([{ type: 'RunStep', step: 'plan', session: { mode: 'resume', sessionId: 'A' }, message: 'smaller, please' }]);
  });

  it('stops with a reason when plan.md is missing', () => {
    const events = planned.slice(0, -1);
    const { job } = drive(newJob(), ...events, finished('plan', { planExists: false }));
    expect(job.stopped?.reason).toBe('plan ended without writing plan.md');
  });

  it('refuses a plan approval when no plan is waiting', () => {
    expect(transition(newJob(), { type: 'PlanApproved' }, T1).rejected).toBe('no plan is waiting for approval');
  });
});

describe('build', () => {
  it('records the builder session and starts a fresh reviewer', () => {
    const { job, effects } = drive(newJob(), ...built);
    expect(job.sessions.builder).toBe('B');
    expect(job.stage).toBe('review');
    expect(job.reviewPasses).toBe(1);
    expect(effects).toEqual([{ type: 'RunStep', step: 'review', session: { mode: 'new' }, message: null }]);
  });

  it('stops with a reason when nothing changed', () => {
    const { job } = drive(newJob(), ...understoodInvisible, started('build', 'B'), finished('build', { hasChanges: false }));
    expect(job.stopped?.reason).toBe('build ended with no change to the code');
  });
});

describe('review', () => {
  it('a clean review waits on Nick to open the PR', () => {
    const { job } = drive(newJob(), ...built, started('review', 'C'), finished('review', { findingsExists: true, openFindings: 0 }));
    expect(job.stage).toBe('pr');
    expect(job.waiting).toEqual({ kind: 'open-pr' });
    expect(job.running).toBe(false);
  });

  it('findings start fix in a fresh session, never the builder session, and the card stays in Review', () => {
    const { job, effects } = drive(newJob(), ...reviewedWithFindings);
    expect(job.stage).toBe('review');
    expect(effects).toEqual([{ type: 'RunStep', step: 'fix', session: { mode: 'new' }, message: FIX_MESSAGE }]);
  });

  it('the reviewer session never becomes the builder or the author', () => {
    const { job } = drive(newJob(), ...built, started('review', 'C'));
    expect(job.sessions).toEqual({ author: 'A', builder: 'B' });
  });

  it('stops with a reason when findings.md is missing', () => {
    const { job } = drive(newJob(), ...built, started('review', 'C'), finished('review', { findingsExists: false }));
    expect(job.stopped?.reason).toBe('review ended without writing findings.md');
  });

  it('stops with a reason when findings.md has no count', () => {
    const { job } = drive(newJob(), ...built, started('review', 'C'), finished('review', { findingsExists: true }));
    expect(job.stopped?.reason).toBe('findings.md does not give a count of open findings');
  });
});

describe('fix and re-check', () => {
  it('a fix is followed by a fresh re-check', () => {
    const { job, effects } = drive(newJob(), ...fixed);
    expect(job.reviewPasses).toBe(2);
    expect(effects).toEqual([{ type: 'RunStep', step: 'recheck', session: { mode: 'new' }, message: null }]);
  });

  it('a clean re-check waits on Nick to open the PR', () => {
    const { job } = drive(newJob(), ...fixed, started('recheck', 'D'), finished('recheck', { findingsExists: true, openFindings: 0 }));
    expect(job.waiting).toEqual({ kind: 'open-pr' });
  });

  it('findings left after the re-check wait on Nick instead of looping', () => {
    const { job, effects } = drive(newJob(), ...fixed, started('recheck', 'D'), finished('recheck', { findingsExists: true, openFindings: 1 }));
    expect(job.waiting).toEqual({ kind: 'findings-remain', openFindings: 1 });
    expect(effects.some((e) => e.type === 'RunStep')).toBe(false);
  });

  it("the findings card's wait keeps findings.md's text for its list, cut when very long; a check without it adds none", () => {
    const text = '## 1. Gap (open)\nWhy: a whole requirement is missing.\nOpen findings: 1';
    const { job } = drive(newJob(), ...fixed, started('recheck', 'D'), finished('recheck', { findingsExists: true, openFindings: 1, findingsText: text }));
    expect(job.waiting).toEqual({ kind: 'findings-remain', openFindings: 1, findingsText: text });
    const long = drive(newJob(), ...fixed, started('recheck', 'D'), finished('recheck', { findingsExists: true, openFindings: 1, findingsText: 'x'.repeat(40000) })).job;
    expect(long.waiting?.kind === 'findings-remain' && long.waiting.findingsText?.length).toBeLessThan(31000);
  });

  it('a first review with open findings goes straight to a fix: there is no findings card for it', () => {
    const { job } = drive(newJob(), ...built, started('review', 'C'), finished('review', { findingsExists: true, openFindings: 2, findingsText: '## 1. x (open)\nOpen findings: 2' }));
    expect(job.waiting).toBeNull();
    expect(job.step).toBe('fix');
  });

  it('Nick can send it back to fix again', () => {
    const { job, effects } = drive(newJob(), ...fixed, started('recheck', 'D'),
      finished('recheck', { findingsExists: true, openFindings: 1 }), { type: 'FindingsDecision', choice: 'fix-again' });
    expect(job.step).toBe('fix');
    expect(effects).toEqual([{ type: 'RunStep', step: 'fix', session: { mode: 'new' }, message: FIX_MESSAGE }]);
  });

  it('Nick can open the PR anyway', () => {
    const { job, effects } = drive(newJob(), ...fixed, started('recheck', 'D'),
      finished('recheck', { findingsExists: true, openFindings: 1 }), { type: 'FindingsDecision', choice: 'open-pr-anyway' });
    expect(job.stage).toBe('pr');
    expect(job.acceptedOpenFindings).toBe(1);
    expect(effects).toEqual([{ type: 'OpenPr', pushBranch: true, openFindings: 1 }]);
  });
});

describe('PR', () => {
  const awaitingPr = [...built, started('review', 'C'), finished('review', { findingsExists: true, openFindings: 0 })];

  it('opens the PR only after Nick approves', () => {
    const { job, effects } = drive(newJob(), ...awaitingPr, { type: 'OpenPrApproved' });
    expect(job.step).toBe('open-pr');
    expect(job.running).toBe(true);
    expect(effects).toEqual([{ type: 'OpenPr', pushBranch: true, openFindings: 0 }]);
  });

  it('records the PR link and waits on the PR approver, not Nick', () => {
    const { job } = drive(newJob(), ...awaitingPr, { type: 'OpenPrApproved' }, finished('open-pr', { prUrl: 'https://example/pr/1' }));
    expect(job.prUrl).toBe('https://example/pr/1');
    expect(job.stage).toBe('pr');
    expect(waitsOnYou(job)).toBe(false);
  });

  it("records when the PR opened, from the event's time, and has no time before it", () => {
    const before = drive(newJob(), ...awaitingPr, { type: 'OpenPrApproved' }).job;
    expect(newJob().prOpenedAt).toBeNull();
    expect(before.prOpenedAt).toBeNull();
    const T2 = '2026-12-11T11:30:00.000Z';
    const t = transition(before, finished('open-pr', { prUrl: 'https://example/pr/1' }), T2);
    expect(t.job.prOpenedAt).toBe(T2);
  });

  it('stops with a reason when no PR link came back', () => {
    const { job } = drive(newJob(), ...awaitingPr, { type: 'OpenPrApproved' }, finished('open-pr', {}));
    expect(job.stopped?.reason).toBe('open-pr ended without a PR link');
  });

  it('a merge moves the card to Done', () => {
    const { job } = drive(newJob(), ...awaitingPr, { type: 'OpenPrApproved' },
      finished('open-pr', { prUrl: 'https://example/pr/1' }), { type: 'PrMerged' });
    expect(job.stage).toBe('done');
  });

  it('refuses a merge before a PR is open', () => {
    expect(transition(newJob(), { type: 'PrMerged' }, T1).rejected).toBe('no PR is open');
  });
});

describe('questions', () => {
  it('a step that asks a question waits on Nick and keeps its session', () => {
    const { job } = drive(newJob(), { type: 'SlotGranted' }, started('understand', 'A'),
      { type: 'StepEnded', step: 'understand', outcome: { kind: 'question', text: 'Which office?' } });
    expect(job.waiting).toEqual({ kind: 'question', text: 'Which office?' });
    expect(job.running).toBe(false);
    expect(job.stepSessionId).toBe('A');
    expect(waitsOnYou(job)).toBe(true);
  });

  it('the answer resumes the same step in the same session', () => {
    const { job, effects } = drive(newJob(), { type: 'SlotGranted' }, started('understand', 'A'),
      { type: 'StepEnded', step: 'understand', outcome: { kind: 'question', text: 'Which office?' } },
      { type: 'QuestionAnswered', answer: 'Leeds' });
    expect(job.waiting).toBeNull();
    expect(job.running).toBe(true);
    expect(effects).toEqual([{ type: 'RunStep', step: 'understand', session: { mode: 'resume', sessionId: 'A' }, message: 'Leeds' }]);
  });

  it('refuses an answer when no question is waiting', () => {
    expect(transition(newJob(), { type: 'QuestionAnswered', answer: 'x' }, T1).rejected).toBe('no question is waiting');
  });
});

describe('approvals', () => {
  const approval = { id: 'p1', tool: 'Bash', summary: 'run npm test' };

  it('a permission prompt shows as an approval and the job waits on Nick while still running', () => {
    const { job, effects } = drive(newJob(), { type: 'SlotGranted' }, { type: 'ApprovalRequested', approval });
    expect(job.approvals).toEqual([approval]);
    expect(job.running).toBe(true);
    expect(waitsOnYou(job)).toBe(true);
    expect(effects[0]?.type).toBe('Notify');
  });

  it('the same prompt twice is shown once', () => {
    const { job } = drive(newJob(), { type: 'SlotGranted' }, { type: 'ApprovalRequested', approval }, { type: 'ApprovalRequested', approval });
    expect(job.approvals).toHaveLength(1);
  });

  it('the answer goes back to the session and clears the card', () => {
    const { job, effects } = drive(newJob(), { type: 'SlotGranted' }, { type: 'ApprovalRequested', approval },
      { type: 'ApprovalAnswered', id: 'p1', allow: true });
    expect(job.approvals).toEqual([]);
    expect(waitsOnYou(job)).toBe(false);
    expect(effects).toEqual([{ type: 'AnswerApproval', id: 'p1', allow: true }]);
  });

  it('refuses a prompt when no step is running', () => {
    expect(transition(newJob(), { type: 'ApprovalRequested', approval }, T1).rejected).toBe('no step is running');
  });

  it('refuses an answer to an unknown prompt', () => {
    expect(transition(newJob(), { type: 'ApprovalAnswered', id: 'nope', allow: true }, T1).rejected).toBe('no approval nope is pending');
  });

  it('prompts left when the session ends are cleared', () => {
    const { job } = drive(newJob(), { type: 'SlotGranted' }, { type: 'ApprovalRequested', approval },
      { type: 'StepEnded', step: 'understand', outcome: { kind: 'failed', reason: 'crashed' } });
    expect(job.approvals).toEqual([]);
  });
});

describe('stopped and resume', () => {
  it('a failed step stops the card with the step and the reason, and notifies', () => {
    const { job, effects } = drive(newJob(), ...understoodInvisible, started('build', 'B'),
      { type: 'StepEnded', step: 'build', outcome: { kind: 'failed', reason: 'usage limit reached' } });
    expect(job.stopped).toEqual({ reason: 'build failed: usage limit reached' });
    expect(job.running).toBe(false);
    expect(effects).toEqual([{ type: 'Notify', text: 'ND-123: stopped: build failed: usage limit reached' }]);
  });

  it('a stopped card waits on Nick, so it shows in the Waiting on you strip: no silent stops', () => {
    const { job } = drive(newJob(), ...understoodInvisible, started('build', 'B'),
      { type: 'StepEnded', step: 'build', outcome: { kind: 'failed', reason: 'x' } });
    expect(job.waiting).toBeNull();
    expect(job.stopped).not.toBeNull();
    expect(waitsOnYou(job)).toBe(true);
  });

  it('Resume restarts the stopped step in its own session, telling it why it stopped', () => {
    const { job, effects } = drive(newJob(), ...understoodInvisible, started('build', 'B'),
      { type: 'StepEnded', step: 'build', outcome: { kind: 'failed', reason: 'usage limit reached' } }, { type: 'Resume' });
    expect(job.stopped).toBeNull();
    expect(job.running).toBe(true);
    expect(effects).toEqual([{
      type: 'RunStep', step: 'build', session: { mode: 'resume', sessionId: 'B' },
      message: 'The app stopped this step: build failed: usage limit reached. Carry on and finish the step.',
    }]);
  });

  it('Resume starts a new session when the step stopped before its session began', () => {
    const { effects } = drive(newJob(), { type: 'SlotGranted' },
      { type: 'StepEnded', step: 'understand', outcome: { kind: 'failed', reason: 'claude not found' } }, { type: 'Resume' });
    expect(effects[0]).toMatchObject({ type: 'RunStep', step: 'understand', session: { mode: 'new' } });
  });

  it('refuses Resume when the card is not stopped', () => {
    expect(transition(newJob(), { type: 'Resume' }, T1).rejected).toBe('job is not stopped');
  });
});

describe('ending a job early', () => {
  it('Cancel ends a running job in Done, keeps the record, and has the runner stop it and remove its worktrees', () => {
    const { job, effects } = drive(newJob(), ...understoodInvisible, started('build', 'B'), { type: 'Cancel' });
    expect(job.stage).toBe('done');
    expect(job.closed).toEqual({ reason: 'cancelled by Nick' });
    expect(job.running).toBe(false);
    expect(job.step).toBeNull();
    expect(job.sessions.builder).toBe('B');
    expect(waitsOnYou(job)).toBe(false);
    expect(effects[0]).toEqual({ type: 'CloseJob', approvals: [] });
  });

  it('Cancel denies the approvals still open', () => {
    const approval = { id: 'p1', tool: 'Bash', summary: 'rm x' };
    const { job, effects } = drive(newJob(), { type: 'SlotGranted' }, { type: 'ApprovalRequested', approval }, { type: 'Cancel' });
    expect(job.approvals).toEqual([]);
    expect(effects[0]).toEqual({ type: 'CloseJob', approvals: ['p1'] });
  });

  it('Cancel works on a waiting, a stopped or a queued job', () => {
    const waiting = drive(newJob(), { type: 'SlotGranted' }, started('understand', 'A'),
      { type: 'StepEnded', step: 'understand', outcome: { kind: 'question', text: 'q' } }).job;
    const stopped = drive(newJob(), { type: 'SlotGranted' },
      { type: 'StepEnded', step: 'understand', outcome: { kind: 'failed', reason: 'x' } }).job;
    for (const before of [waiting, stopped, newJob()]) {
      const { job } = drive(before, { type: 'Cancel' });
      expect(job.closed).not.toBeNull();
      expect(job.waiting).toBeNull();
      expect(job.stopped).toBeNull();
    }
  });

  it('refuses Cancel while the PR is being opened, and once the job has ended', () => {
    const awaitingPr = [...built, started('review', 'C'), finished('review', { findingsExists: true, openFindings: 0 })];
    const opening = drive(newJob(), ...awaitingPr, { type: 'OpenPrApproved' }).job;
    expect(transition(opening, { type: 'Cancel' }, T1).rejected).toBe('the PR is being opened: cancel once that ends');
    const cancelled = drive(newJob(), { type: 'Cancel' }).job;
    expect(transition(cancelled, { type: 'Cancel' }, T1).rejected).toBe('the job has already ended');
  });

  it('understand ends the job when it finds the request does not belong here', () => {
    const { job, effects } = drive(newJob(), { type: 'SlotGranted' }, started('understand', 'A'),
      finished('understand', { stopReason: 'ND-123 is about the members hub, not this repo', briefExists: false }));
    expect(job.stage).toBe('done');
    expect(job.closed).toEqual({ reason: 'understand stopped it: ND-123 is about the members hub, not this repo' });
    expect(effects.some((e) => e.type === 'RunStep')).toBe(false);
    expect(effects[0]).toEqual({ type: 'CloseJob', approvals: [] });
  });
});

describe('a restart in a repo that asks first', () => {
  it('stops a job that was mid-step with no new run, so Nick chooses Resume or Cancel', () => {
    const { job, effects } = drive(newJob(), ...understoodInvisible, started('build', 'B'), { type: 'Interrupted' });
    expect(job.stopped).toEqual({ reason: 'Interrupted while build was running' });
    expect(job.running).toBe(false);
    expect(waitsOnYou(job)).toBe(true);
    expect(effects.some((e) => e.type === 'RunStep' || e.type === 'CloseJob')).toBe(false);
    expect(drive(job, { type: 'Resume' }).effects[0]).toMatchObject({ type: 'RunStep', step: 'build', session: { mode: 'resume', sessionId: 'B' } });
    expect(drive(job, { type: 'Cancel' }).job.closed).not.toBeNull();
  });

  it('leaves a job that was not mid-step as it was', () => {
    const queued = newJob();
    expect(transition(queued, { type: 'Interrupted' }, T1).job).toBe(queued);
  });
});

describe('app restart', () => {
  it('a step that was running resumes its session', () => {
    const { job, effects } = drive(newJob(), ...understoodInvisible, started('build', 'B'), { type: 'AppRestarted' });
    expect(job.running).toBe(true);
    expect(effects).toEqual([{
      type: 'RunStep', step: 'build', session: { mode: 'resume', sessionId: 'B' },
      message: 'The app restarted while this step was running. Carry on and finish the step.',
    }]);
  });

  it('survives a JSON round trip mid-step (the job as stored in SQLite)', () => {
    const before = drive(newJob(), ...understoodInvisible, started('build', 'B')).job;
    const stored = JSON.parse(JSON.stringify(before)) as Job;
    expect(stored).toEqual(before);
    const { effects } = drive(stored, { type: 'AppRestarted' });
    expect(effects[0]).toMatchObject({ type: 'RunStep', step: 'build', session: { mode: 'resume', sessionId: 'B' } });
  });

  it('a step whose session had not started yet starts a new one', () => {
    const { effects } = drive(newJob(), { type: 'SlotGranted' }, { type: 'AppRestarted' });
    expect(effects[0]).toMatchObject({ type: 'RunStep', step: 'understand', session: { mode: 'new' } });
  });

  it('approvals from the dead process are dropped; the resumed session asks again', () => {
    const approval = { id: 'p1', tool: 'Bash', summary: 'run npm test' };
    const { job } = drive(newJob(), { type: 'SlotGranted' }, { type: 'ApprovalRequested', approval }, { type: 'AppRestarted' });
    expect(job.approvals).toEqual([]);
  });

  it('a restart while opening the PR stops the card rather than pushing twice', () => {
    const awaitingPr = [...built, started('review', 'C'), finished('review', { findingsExists: true, openFindings: 0 })];
    const { job, effects } = drive(newJob(), ...awaitingPr, { type: 'OpenPrApproved' }, { type: 'AppRestarted' });
    expect(job.stopped?.reason).toBe('the app restarted while opening the PR. Check the branch and the PR, then Resume');
    expect(effects.some((e) => e.type === 'OpenPr')).toBe(false);
  });

  it('waiting, queued and stopped jobs are left as they are', () => {
    const build = { kind: 'build' as const, ticketKey: null };
    const queued = newJob(build);
    const waiting = drive(newJob(build), { type: 'SlotGranted' }, started('understand', 'A'),
      { type: 'StepEnded', step: 'understand', outcome: { kind: 'question', text: 'q' } }).job;
    const stopped = drive(newJob(build), { type: 'SlotGranted' },
      { type: 'StepEnded', step: 'understand', outcome: { kind: 'failed', reason: 'x' } }).job;
    for (const job of [queued, waiting, stopped]) {
      const t = transition(job, { type: 'AppRestarted' }, T1);
      expect(t.job).toBe(job);
      expect(t.effects).toEqual([]);
    }
  });
});

describe('resuming a PR step that stopped', () => {
  const awaitingPr = [...built, started('review', 'C'), finished('review', { findingsExists: true, openFindings: 0 })];
  const prFailed = [...awaitingPr, { type: 'OpenPrApproved' },
    { type: 'StepEnded', step: 'open-pr', outcome: { kind: 'failed', reason: 'push rejected' } }] as JobEvent[];
  const checking = [...prFailed, { type: 'Resume' }] as JobEvent[];

  it('Resume first checks, read-only, whether the branch or PR already exists', () => {
    const { job, effects } = drive(newJob(), ...checking);
    expect(job.step).toBe('check-pr');
    expect(job.running).toBe(true);
    expect(effects).toEqual([{ type: 'CheckPr' }]);
  });

  it('Resume after the app restarted mid-PR also checks first', () => {
    const { effects } = drive(newJob(), ...awaitingPr, { type: 'OpenPrApproved' }, { type: 'AppRestarted' }, { type: 'Resume' });
    expect(effects).toEqual([{ type: 'CheckPr' }]);
  });

  it('nothing found: opens the PR as normal', () => {
    const { effects } = drive(newJob(), ...checking, finished('check-pr', { branchPushed: false, prUrl: null }));
    expect(effects).toEqual([{ type: 'OpenPr', pushBranch: true, openFindings: 0 }]);
  });

  it('a PR found: waits on Nick to carry on or start again', () => {
    const { job } = drive(newJob(), ...checking, finished('check-pr', { branchPushed: true, prUrl: 'https://example/pr/7' }));
    expect(job.waiting).toEqual({ kind: 'pr-found', prUrl: 'https://example/pr/7', branchPushed: true });
    expect(job.running).toBe(false);
    expect(waitsOnYou(job)).toBe(true);
  });

  it('carrying on with a PR found adopts it, with nothing pushed or opened', () => {
    const { job, effects } = drive(newJob(), ...checking,
      finished('check-pr', { branchPushed: true, prUrl: 'https://example/pr/7' }), { type: 'PrFoundDecision', choice: 'carry-on' });
    expect(job.prUrl).toBe('https://example/pr/7');
    expect(job.step).toBeNull();
    expect(waitsOnYou(job)).toBe(false);
    expect(effects.some((e) => e.type === 'OpenPr')).toBe(false);
  });

  it('taking over a PR found records the time it was taken over as when it opened', () => {
    const found = drive(newJob(), ...checking, finished('check-pr', { branchPushed: true, prUrl: 'https://example/pr/7' })).job;
    expect(found.prOpenedAt).toBeNull();
    const T2 = '2026-12-11T11:30:00.000Z';
    expect(transition(found, { type: 'PrFoundDecision', choice: 'carry-on' }, T2).job.prOpenedAt).toBe(T2);
  });

  it('carrying on with only the branch pushed opens the PR without pushing again', () => {
    const { effects } = drive(newJob(), ...checking,
      finished('check-pr', { branchPushed: true, prUrl: null }), { type: 'PrFoundDecision', choice: 'carry-on' });
    expect(effects).toEqual([{ type: 'OpenPr', pushBranch: false, openFindings: 0 }]);
  });

  it('starting again pushes and opens as normal', () => {
    const { effects } = drive(newJob(), ...checking,
      finished('check-pr', { branchPushed: true, prUrl: null }), { type: 'PrFoundDecision', choice: 'start-again' });
    expect(effects).toEqual([{ type: 'OpenPr', pushBranch: true, openFindings: 0 }]);
  });

  it('accepted open findings still go into the PR after a stop and resume', () => {
    const { effects } = drive(newJob(), ...fixed, started('recheck', 'D'),
      finished('recheck', { findingsExists: true, openFindings: 2 }), { type: 'FindingsDecision', choice: 'open-pr-anyway' },
      { type: 'StepEnded', step: 'open-pr', outcome: { kind: 'failed', reason: 'network' } }, { type: 'Resume' },
      finished('check-pr', { branchPushed: false, prUrl: null }));
    expect(effects).toEqual([{ type: 'OpenPr', pushBranch: true, openFindings: 2 }]);
  });

  it('stops with a reason when the check does not say whether the branch is pushed', () => {
    const { job } = drive(newJob(), ...checking, finished('check-pr', {}));
    expect(job.stopped?.reason).toBe('check-pr ended without saying whether the branch is pushed');
  });

  it('a restart during the check runs the check again, since it is read-only', () => {
    const { effects } = drive(newJob(), ...checking, { type: 'AppRestarted' });
    expect(effects).toEqual([{ type: 'CheckPr' }]);
  });

  it('refuses a decision when no earlier PR attempt is waiting', () => {
    expect(transition(newJob(), { type: 'PrFoundDecision', choice: 'carry-on' }, T1).rejected)
      .toBe('no earlier PR attempt is waiting on a decision');
  });
});

describe('stale events', () => {
  it('refuses a step ending that is not the running step', () => {
    const job = drive(newJob(), { type: 'SlotGranted' }).job;
    const t = transition(job, finished('build', { hasChanges: true }), T1);
    expect(t.rejected).toBe('no build step is running');
    expect(t.job).toBe(job);
  });

  it('refuses a second slot for a job already started', () => {
    const job = drive(newJob(), { type: 'SlotGranted' }).job;
    expect(transition(job, { type: 'SlotGranted' }, T1).rejected).toBe('job is not waiting for a slot');
  });
});

describe('scheduler', () => {
  it('starts queued jobs oldest first, up to the free slots', () => {
    const running = drive(newJob({ id: 'r1' }), { type: 'SlotGranted' }).job;
    const q1 = newJob({ id: 'q1' }, '2026-12-11T08:00:00.000Z');
    const q2 = newJob({ id: 'q2' }, '2026-12-11T08:30:00.000Z');
    const q3 = newJob({ id: 'q3' }, '2026-12-11T08:10:00.000Z');
    expect(jobsToStart([running, q1, q2, q3], 3).map((j) => j.id)).toEqual(['q1', 'q3']);
  });

  it('runs five sessions at once by default', () => {
    const queued = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id, i) => newJob({ id }, `2026-12-11T08:0${i}:00.000Z`));
    expect(DEFAULT_SLOTS).toBe(5);
    expect(jobsToStart(queued).map((j) => j.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('a job waiting on Nick does not hold a slot', () => {
    const waiting = drive(newJob({ id: 'w' }), { type: 'SlotGranted' }, started('understand', 'A'),
      { type: 'StepEnded', step: 'understand', outcome: { kind: 'question', text: 'q' } }).job;
    expect(jobsToStart([waiting, newJob({ id: 'q' })], 1).map((j) => j.id)).toEqual(['q']);
  });
});

describe('the base branch', () => {
  const planned = [
    { type: 'SlotGranted' },
    started('understand', 'A'),
    finished('understand', { briefExists: true, doneWhenExists: true, visibleChange: true }),
    started('plan', 'A'),
    finished('plan', { planExists: true }),
  ] as JobEvent[];

  it('is on the card from the start', () => {
    expect(newJob({ baseBranch: 'live' }).baseBranch).toBe('live');
  });

  it('changes while queued with nothing to move, since there is no worktree yet', () => {
    const t = transition(newJob(), { type: 'BaseChanged', branch: 'live' }, T1);
    expect(t.job.baseBranch).toBe('live');
    expect(t.effects.map((e) => e.type)).toEqual(['Notify']);
  });

  it('moves the worktree when changed at the plan gate', () => {
    const { job, effects } = drive(newJob(), ...planned, { type: 'BaseChanged', branch: 'live' });
    expect(job.baseBranch).toBe('live');
    expect(job.waiting).toEqual({ kind: 'approve-plan' });
    expect(effects[0]).toEqual({ type: 'MoveBase', branch: 'live' });
  });

  it('cannot change while a step runs, or once the build has started', () => {
    const running = drive(newJob(), { type: 'SlotGranted' }).job;
    expect(transition(running, { type: 'BaseChanged', branch: 'live' }, T1).rejected).toContain('before the build starts');
    const building = drive(newJob(), ...planned, { type: 'PlanApproved' }).job;
    expect(transition(building, { type: 'BaseChanged', branch: 'live' }, T1).rejected).toContain('before the build starts');
  });

  it('changing to the same branch does nothing', () => {
    const t = transition(newJob(), { type: 'BaseChanged', branch: 'main' }, T1);
    expect(t.rejected).toBeNull();
    expect(t.effects).toEqual([]);
  });
});

describe('what counts as fixed', () => {
  it('stops the card when understand writes no done-when.md', () => {
    const { job } = drive(newJob(), { type: 'SlotGranted' }, started('understand', 'A'),
      finished('understand', { briefExists: true, doneWhenExists: false, visibleChange: false }));
    expect(job.stopped?.reason).toBe('understand ended without writing done-when.md');
  });
});

describe('Jira writes', () => {
  const claimDrafts: DraftWrite[] = [
    { id: 'claim-1', ticket: 'ND-123', kind: 'transition', value: 'In Progress', comment: null, title: 'Move ND-123 to In Progress' },
    { id: 'claim-2', ticket: 'NT-9', kind: 'internal-note', value: 'Picked up. Next update by [day and time].', comment: null, title: 'Internal note on NT-9' },
    { id: 'claim-3', ticket: 'NT-9', kind: 'labs', value: 'yes', comment: null, title: 'Worked on by Labs = yes on NT-9' },
  ];
  const proposed = (): Job =>
    drive(newJob(), { type: 'SlotGranted' }, { type: 'JiraWritesProposed', moment: 'claim', writes: claimDrafts }).job;
  const ended = (id: string, ok = true): JobEvent => ({ type: 'JiraWriteEnded', id, ok, result: ok ? 'done' : 'Jira said no' });

  it('reading the ticket is on the list while it runs, and the drafts take its place', () => {
    const reading = drive(newJob(), { type: 'SlotGranted' }).job;
    expect(reading.jiraWrites.map((w) => `${w.id} ${w.state}`)).toEqual(['read-claim writing']);
    expect(waitsOnYou(reading)).toBe(false);
    const job = proposed();
    expect(job.jiraWrites.map((w) => `${w.id} ${w.state}`)).toEqual(['claim-1 proposed', 'claim-2 proposed', 'claim-3 proposed']);
    expect(waitsOnYou(job)).toBe(true);
  });

  it('are approved one at a time, in order, and each is made only once approved', () => {
    let job = proposed();
    expect(transition(job, { type: 'JiraWriteApproved', id: 'claim-2' }, T1).rejected).toContain('Move ND-123 to In Progress first');
    const t = drive(job, { type: 'JiraWriteApproved', id: 'claim-1' });
    expect(t.effects).toEqual([{ type: 'WriteJira', write: { ...claimDrafts[0], state: 'writing', result: null } }]);
    expect(waitsOnYou(t.job)).toBe(false);
    job = drive(t.job, ended('claim-1')).job;
    expect(job.jiraWrites[0]?.state).toBe('done');
    expect(waitsOnYou(job)).toBe(true);
  });

  it('a note with a gap in square brackets is refused until Nick fills it, then written as he edited it', () => {
    const job = drive(proposed(), { type: 'JiraWriteApproved', id: 'claim-1' }, ended('claim-1')).job;
    expect(transition(job, { type: 'JiraWriteApproved', id: 'claim-2' }, T1).rejected).toBe('fill in the parts in square brackets first');
    const t = drive(job, { type: 'JiraWriteApproved', id: 'claim-2', value: 'Picked up. Next update by Friday 16:00.' });
    expect(t.effects[0]).toMatchObject({ type: 'WriteJira', write: { id: 'claim-2', value: 'Picked up. Next update by Friday 16:00.' } });
  });

  it('a skip moves on; a failure waits on Nick to retry or skip', () => {
    let job = drive(proposed(), { type: 'JiraWriteSkipped', id: 'claim-1' }).job;
    expect(job.jiraWrites[0]).toMatchObject({ state: 'skipped', result: 'skipped by Nick' });
    job = drive(job, { type: 'JiraWriteApproved', id: 'claim-2', value: 'Picked up. Next update by Friday 16:00.' }, ended('claim-2', false)).job;
    expect(job.jiraWrites[1]).toMatchObject({ state: 'failed', result: 'Jira said no' });
    expect(waitsOnYou(job)).toBe(true);
    const retry = drive(job, { type: 'JiraWriteApproved', id: 'claim-2' });
    expect(retry.effects[0]).toMatchObject({ type: 'WriteJira', write: { id: 'claim-2', value: 'Picked up. Next update by Friday 16:00.' } });
  });

  it('a failed read waits on Nick, and Read again reads again', () => {
    const job = drive(newJob(), { type: 'SlotGranted' }, { type: 'JiraReadFailed', moment: 'claim', reason: 'twg not signed in' }).job;
    expect(job.jiraWrites[0]).toMatchObject({ kind: 'read', state: 'failed', result: 'twg not signed in' });
    expect(waitsOnYou(job)).toBe(true);
    const t = drive(job, { type: 'JiraWriteApproved', id: 'read-claim' });
    expect(t.effects).toEqual([{ type: 'ProposeJira', moment: 'claim' }]);
    expect(t.job.jiraWrites[0]?.state).toBe('writing');
  });

  it('a write going when the app stopped is handed back to Nick, to check and retry or skip', () => {
    const job = drive(proposed(), { type: 'JiraWriteApproved', id: 'claim-1' }).job;
    for (const event of [{ type: 'AppRestarted' }, { type: 'Interrupted' }] as JobEvent[]) {
      const after = transition({ ...job, running: false }, event, T1).job;
      expect(after.jiraWrites[0]).toMatchObject({ state: 'failed', result: 'the app stopped during this write: check ND-123 in Jira, then Retry or Skip' });
    }
  });

  it('the PR and the merge each read the ticket for their writes; a build job writes nothing', () => {
    const awaitingPr = [...built, started('review', 'C'), finished('review', { findingsExists: true, openFindings: 0 })];
    const opened = drive(newJob(), ...awaitingPr, { type: 'OpenPrApproved' }, finished('open-pr', { prUrl: 'https://x/pr/1' }));
    expect(opened.effects).toContainEqual({ type: 'ProposeJira', moment: 'pr' });
    const merged = drive(opened.job, { type: 'PrMerged' });
    expect(merged.effects).toContainEqual({ type: 'ProposeJira', moment: 'merged' });
    const buildJob = drive(newJob({ kind: 'build', ticketKey: null }), ...awaitingPr, { type: 'OpenPrApproved' }, finished('open-pr', { prUrl: 'https://x/pr/1' }), { type: 'PrMerged' });
    expect(buildJob.job.jiraWrites).toEqual([]);
  });

  it('Cancel leaves the writes not yet made unmade', () => {
    const job = drive(proposed(), { type: 'Cancel' }).job;
    expect(job.jiraWrites.map((w) => w.state)).toEqual(['skipped', 'skipped', 'skipped']);
    expect(waitsOnYou(job)).toBe(false);
  });
});

describe('clearing a done job', () => {
  const awaitingPr = [...built, started('review', 'C'), finished('review', { findingsExists: true, openFindings: 0 })];
  const prOpened = [...awaitingPr, { type: 'OpenPrApproved' }, finished('open-pr', { prUrl: 'https://x/pr/1' })] as JobEvent[];
  /** A build job (no Jira writes) taken to a merge. */
  const merged = (): Job => drive(newJob({ kind: 'build', ticketKey: null }), ...prOpened, { type: 'PrMerged' }).job;
  /** A build job cancelled at the PR: the app's record says its PR is still open. */
  const cancelledAtPr = (): Job => drive(newJob({ kind: 'build', ticketKey: null }), ...prOpened, { type: 'Cancel' }).job;
  const DAY = 24 * 60 * 60 * 1000;
  const later = (ms: number): string => new Date(Date.parse(T1) + ms).toISOString();

  it('marks a merged done job cleared, with when, asks for its worktrees to go, and keeps the rest of its record', () => {
    const before = merged();
    expect(prStillOpen(before)).toBe(false);
    const t = transition(before, { type: 'Clear' }, T1);
    expect(t.rejected).toBeNull();
    expect(t.job.cleared).toEqual({ at: T1, auto: false });
    expect(t.effects[0]).toEqual({ type: 'RemoveWorktrees' });
    expect(t.effects.map((e) => e.type)).toEqual(['RemoveWorktrees', 'Notify']);
    expect({ ...t.job, cleared: null }).toEqual(before);
    expect(waitsOnYou(t.job)).toBe(false);
  });

  it('refuses a job that is not done, and leaves it unchanged', () => {
    const queued = newJob();
    const running = drive(newJob(), { type: 'SlotGranted' }).job;
    const atPr = drive(newJob({ kind: 'build', ticketKey: null }), ...prOpened).job;
    const stopped = drive(newJob(), { type: 'SlotGranted' }, finished('understand', {})).job;
    expect(stopped.stopped).not.toBeNull();
    for (const job of [queued, running, atPr, stopped]) {
      for (const event of [{ type: 'Clear' }, { type: 'Clear', anyway: true }, { type: 'AutoClear' }] as JobEvent[]) {
        const t = transition(job, event, later(30 * DAY));
        expect(t.rejected).toBe('only a done job can be cleared');
        expect(t.job).toBe(job);
        expect(t.effects).toEqual([]);
      }
    }
  });

  it('clearing a job already cleared changes nothing', () => {
    const cleared = drive(merged(), { type: 'Clear' }).job;
    const t = transition(cleared, { type: 'Clear' }, later(DAY));
    expect(t.rejected).toBe('it is already cleared');
    expect(t.job).toBe(cleared);
    expect(transition(cleared, { type: 'AutoClear' }, later(30 * DAY)).rejected).toBe('it is already cleared');
  });

  it('asks before clearing a job whose PR is still open, and clears it anyway once told to', () => {
    const job = cancelledAtPr();
    expect(job.stage).toBe('done');
    expect(prStillOpen(job)).toBe(true);
    const asked = transition(job, { type: 'Clear' }, T1);
    expect(asked.rejected).toBe('its PR is still open: clear anyway?');
    expect(PR_OPEN_QUESTION).toBe('its PR is still open: clear anyway?');
    expect(asked.job).toBe(job);
    expect(asked.effects).toEqual([]);
    const anyway = transition(job, { type: 'Clear', anyway: true }, T1);
    expect(anyway.rejected).toBeNull();
    expect(anyway.job.cleared).toEqual({ at: T1, auto: false });
    expect(anyway.job.prUrl).toBe('https://x/pr/1');
  });

  it('a job cancelled before any PR has none open, so it clears with no question', () => {
    const job = drive(newJob({ kind: 'build', ticketKey: null }), { type: 'Cancel' }).job;
    expect(prStillOpen(job)).toBe(false);
    expect(transition(job, { type: 'Clear' }, T1).rejected).toBeNull();
  });

  it('a Jira write still proposed, writing or failed keeps a done job on the board, by hand or automatically', () => {
    const write = (state: JiraWrite['state']): JiraWrite => ({ id: 'merged-1', ticket: 'ND-123', kind: 'transition', value: 'Done', comment: null, title: 'Move ND-123 to Done', state, result: null });
    for (const state of ['proposed', 'writing', 'failed'] as const) {
      const job: Job = { ...merged(), jiraWrites: [write('done'), write(state)] };
      for (const event of [{ type: 'Clear' }, { type: 'Clear', anyway: true }, { type: 'AutoClear' }] as JobEvent[]) {
        const t = transition(job, event, later(30 * DAY));
        expect(t.rejected).toBe('it still waits on you: answer its Jira writes first');
        expect(t.job).toBe(job);
      }
    }
    for (const state of ['done', 'skipped'] as const) {
      expect(transition({ ...merged(), jiraWrites: [write(state)] }, { type: 'Clear' }, T1).rejected).toBeNull();
    }
  });

  it('a ticket job merged lands in Done with its merged writes, and those block Clear until answered', () => {
    const job = drive(newJob(), ...prOpened, { type: 'JiraWritesProposed', moment: 'pr', writes: [] }, { type: 'PrMerged' }).job;
    expect(job.stage).toBe('done');
    expect(transition(job, { type: 'Clear' }, T1).rejected).toBe('it still waits on you: answer its Jira writes first');
  });

  it('clears itself once more than 7 days in Done, marked automatic; not at 6 or exactly 7 days', () => {
    const job = merged();
    expect(job.stageSince).toBe(T1);
    expect(transition(job, { type: 'AutoClear' }, later(6 * DAY)).rejected).toBe('it has been in Done 7 days or less');
    expect(transition(job, { type: 'AutoClear' }, later(AUTO_CLEAR_MS)).rejected).toBe('it has been in Done 7 days or less');
    const t = transition(job, { type: 'AutoClear' }, later(AUTO_CLEAR_MS + 1));
    expect(t.rejected).toBeNull();
    expect(t.job.cleared).toEqual({ at: later(AUTO_CLEAR_MS + 1), auto: true });
    expect(t.effects.map((e) => e.type)).toEqual(['RemoveWorktrees', 'Notify']);
  });

  it('never clears an open PR by itself, at any age', () => {
    const t = transition(cancelledAtPr(), { type: 'AutoClear' }, later(365 * DAY));
    expect(t.rejected).toBe('its PR is still open: only Nick clears it');
    expect(t.job.cleared).toBeNull();
  });
});

describe('investigating first', () => {
  const investigation = (): Job => newJob({ kind: 'investigate', repoPath: '', baseBranch: '' });

  it('runs understand with no Jira writes: investigating is not claiming the ticket', () => {
    const t = drive(investigation(), { type: 'SlotGranted' });
    expect(t.effects).toEqual([{ type: 'RunStep', step: 'understand', session: { mode: 'new' }, message: null }]);
    expect(t.job.jiraWrites).toEqual([]);
  });

  it('ends one of three ways: the repo it is in, the engineer saying stop, or a question', () => {
    const running = drive(investigation(), { type: 'SlotGranted' }, started('understand', 'A')).job;

    const found = drive(running, finished('understand', { foundRepo: { repo: 'members-hub', why: 'the report is built there' } })).job;
    expect(found.waiting).toEqual({ kind: 'repo-found', repo: 'members-hub', why: 'the report is built there' });
    expect(waitsOnYou(found)).toBe(true);

    const notCode = drive(running, finished('understand', { stopReason: 'an automated report email, not code' })).job;
    expect(notCode.stage).toBe('done');
    expect(notCode.closed?.reason).toBe('understand stopped it: an automated report email, not code');

    const asked = drive(running, { type: 'StepEnded', step: 'understand', outcome: { kind: 'question', text: 'Which product?' } }).job;
    expect(asked.waiting).toEqual({ kind: 'question', text: 'Which product?' });
  });

  it('stops when it ends with none of the three, and never moves on to plan or build', () => {
    const running = drive(investigation(), { type: 'SlotGranted' }, started('understand', 'A')).job;
    const t = drive(running, finished('understand', { briefExists: true, doneWhenExists: true, visibleChange: false }));
    expect(t.job.stopped?.reason).toContain('found.md');
    expect(t.effects.some((e) => e.type === 'RunStep')).toBe(false);
  });

  it('closes once Nick carries the ticket on in the repo it found, naming the new job', () => {
    const found = drive(investigation(), { type: 'SlotGranted' }, started('understand', 'A'), finished('understand', { foundRepo: { repo: 'hub', why: 'x' } })).job;
    const t = drive(found, { type: 'InvestigationHandedOn', jobId: 'nd-123-abc', repoName: 'hub' });
    expect(t.job.closed?.reason).toBe("investigated: it's in hub; carried on as nd-123-abc");
    expect(t.effects[0]).toEqual({ type: 'CloseJob', approvals: [] });
    expect(transition(investigation(), { type: 'InvestigationHandedOn', jobId: 'x', repoName: 'hub' }, T1).rejected).toBe('no investigation result is waiting');
  });
});

describe('the claim before the build', () => {
  const claimDrafts: DraftWrite[] = [
    { id: 'claim-1', ticket: 'ND-123', kind: 'assign', value: 'acc-nick', comment: null, title: 'Assign ND-123 to Nick' },
    { id: 'claim-2', ticket: 'ND-123', kind: 'transition', value: 'In Progress', comment: null, title: 'Move ND-123 to In Progress' },
  ];
  const understood = [
    { type: 'SlotGranted' },
    { type: 'JiraWritesProposed', moment: 'claim', writes: claimDrafts },
    started('understand', 'A'),
    finished('understand', { briefExists: true, doneWhenExists: true, visibleChange: false }),
  ] as JobEvent[];

  it('holds the build, waiting on Nick, while a claim write is not yet made or skipped', () => {
    const t = drive(newJob(), ...understood);
    expect(t.job.waiting).toEqual({ kind: 'claim-first' });
    expect(t.job.step).toBe('build');
    expect(t.job.running).toBe(false);
    expect(t.effects.some((e) => e.type === 'RunStep')).toBe(false);
    expect(waitsOnYou(t.job)).toBe(true);
  });

  it('starts the build as soon as the last claim write is made, or skipped', () => {
    const one = drive(newJob(), ...understood, { type: 'JiraWriteApproved', id: 'claim-1' }, { type: 'JiraWriteEnded', id: 'claim-1', ok: true, result: 'assigned' });
    expect(one.job.waiting).toEqual({ kind: 'claim-first' });
    const t = drive(one.job, { type: 'JiraWriteSkipped', id: 'claim-2' });
    expect(t.job.running).toBe(true);
    expect(t.job.waiting).toBeNull();
    expect(t.effects).toContainEqual({ type: 'RunStep', step: 'build', session: { mode: 'new' }, message: null });
  });

  it('keeps holding when a claim write fails, until Nick retries or skips it', () => {
    const failed = drive(newJob(), ...understood, { type: 'JiraWriteApproved', id: 'claim-1' }, { type: 'JiraWriteEnded', id: 'claim-1', ok: false, result: 'no' }).job;
    expect(failed.waiting).toEqual({ kind: 'claim-first' });
    expect(failed.running).toBe(false);
  });

  it('holds the build after the plan is approved too, and never holds a job with no ticket', () => {
    const planned = drive(
      newJob(),
      { type: 'SlotGranted' },
      { type: 'JiraWritesProposed', moment: 'claim', writes: claimDrafts },
      started('understand', 'A'),
      finished('understand', { briefExists: true, doneWhenExists: true, visibleChange: true }),
      started('plan', 'A'),
      finished('plan', { planExists: true }),
      { type: 'PlanApproved' },
    );
    expect(planned.job.waiting).toEqual({ kind: 'claim-first' });
    const build = drive(newJob({ kind: 'build', ticketKey: null }), { type: 'SlotGranted' }, started('understand', 'A'), finished('understand', { briefExists: true, doneWhenExists: true, visibleChange: false }));
    expect(build.job.running).toBe(true);
    expect(build.job.step).toBe('build');
  });
});

describe('a claim with nothing to write (a later part of a split ticket)', () => {
  const claimNone = [
    { type: 'SlotGranted' },
    { type: 'JiraWritesProposed', moment: 'claim', writes: [] },
    started('understand', 'A'),
    finished('understand', { briefExists: true, doneWhenExists: true, visibleChange: false }),
  ] as JobEvent[];

  it('lets the build start at once: nothing waits, and the claim read is gone', () => {
    const t = drive(newJob(), ...claimNone);
    expect(t.job.waiting).toBeNull();
    expect(t.job.running).toBe(true);
    expect(t.job.step).toBe('build');
    expect(t.job.jiraWrites).toEqual([]);
    expect(t.effects).toContainEqual({ type: 'RunStep', step: 'build', session: { mode: 'new' }, message: null });
  });

  it('a merged moment with nothing to write leaves the job in Done with nothing waiting', () => {
    const atPr = { ...newJob(), stage: 'pr' as const, step: null, running: false, prUrl: 'https://x/pr/1', jiraWrites: [] };
    const merged = drive(atPr, { type: 'PrMerged' }).job;
    expect(merged.stage).toBe('done');
    const t = drive(merged, { type: 'JiraWritesProposed', moment: 'merged', writes: [] });
    expect(t.job.stage).toBe('done');
    expect(t.job.jiraWrites).toEqual([]);
    expect(t.job.closed).toBeNull();
    expect(waitsOnYou(t.job)).toBe(false);
  });
});

describe('stageOf', () => {
  it('puts each step in its column: Bring up to date in Building, Leave it as it was at the PR', () => {
    const stages: Record<StepName, string> = {
      understand: 'understanding',
      plan: 'plan',
      'plan-phase': 'plan',
      build: 'building',
      update: 'building',
      review: 'review',
      fix: 'review',
      recheck: 'review',
      'open-pr': 'pr',
      'check-pr': 'pr',
      'leave-update': 'pr',
    };
    for (const [step, stage] of Object.entries(stages)) expect([step, stageOf(step as StepName)]).toEqual([step, stage]);
  });
});

describe('a PR that conflicts with its trunk', () => {
  const opened = [...built, started('review', 'C'), finished('review', { findingsExists: true, openFindings: 0 }), { type: 'OpenPrApproved' },
    finished('open-pr', { prUrl: 'https://x/pr/1' })] as JobEvent[];
  /** A build job (no Jira writes) at an open PR, as the read last found it. */
  const atPr = (state: 'mergeable' | 'conflicts' | 'unknown' | null, files: string[] = state === 'conflicts' ? ['a.txt'] : []): Job => {
    const job = drive(newJob({ kind: 'build', ticketKey: null }), ...opened).job;
    return state === null ? job : drive(job, { type: 'PrMergeRead', state, files }).job;
  };
  const updateFinished = (check: object): JobEvent => finished('update', check);

  it('keeps what the read found, with when, at an open PR with no step on it', () => {
    const job = atPr('conflicts', ['a.txt', 'b.ts']);
    expect(job.prMerge).toEqual({ state: 'conflicts', files: ['a.txt', 'b.ts'], at: T1 });
    expect(conflictOf(job)).toEqual({ trunk: 'main', files: ['a.txt', 'b.ts'] });
    // It is not a wait: the card and the job screen show it, Waiting on you doesn't.
    expect(waitsOnYou(job)).toBe(false);
    expect(conflictOf(atPr('unknown'))).toBeNull();
    expect(conflictOf(atPr('mergeable'))).toBeNull();
  });

  it('refuses a read before the PR is open, or while a step is on the job', () => {
    const read: JobEvent = { type: 'PrMergeRead', state: 'conflicts', files: [] };
    expect(transition(newJob(), read, T1).rejected).toBe('no PR is open with no step on it');
    const updating = drive(atPr('conflicts'), { type: 'BringUpToDate' }).job;
    const t = transition(updating, { type: 'PrMergeRead', state: 'mergeable', files: [] }, T1);
    expect(t.rejected).toBe('no PR is open with no step on it');
    expect(t.job).toBe(updating);
  });

  it('refuses "It is merged" while the PR conflicts, and leaves the job as it was', () => {
    const job = atPr('conflicts');
    const t = transition(job, { type: 'PrMerged' }, T1);
    expect(t.rejected).toBe('the PR conflicts with main: Bring up to date first');
    expect(t.job).toBe(job);
    expect(t.effects).toEqual([]);
    for (const state of ['mergeable', 'unknown', null] as const) {
      const merged = drive(atPr(state), { type: 'PrMerged' }).job;
      expect(merged).toMatchObject({ stage: 'done', prMerge: null });
    }
  });

  it('an UNKNOWN read after a conflict shows nothing new: the conflict stands and "It is merged" is still refused', () => {
    const job = drive(atPr('conflicts', ['a.txt']), { type: 'PrMergeRead', state: 'unknown', files: [] }).job;
    expect(conflictOf(job)).toEqual({ trunk: 'main', files: ['a.txt'] });
    expect(transition(job, { type: 'PrMerged' }, T1).rejected).toBe('the PR conflicts with main: Bring up to date first');
  });

  it('Bring up to date runs the update as a fresh Claude session back in Building, told the app has started the merge', () => {
    const { job, effects } = drive(atPr('conflicts'), { type: 'BringUpToDate' });
    expect(job).toMatchObject({ stage: 'building', step: 'update', running: true, stepSessionId: null });
    expect(effects).toEqual([{ type: 'RunStep', step: 'update', session: { mode: 'new' }, message: updateMessage('main') }]);
    // Not "origin/main": the trunk comes from the repo's PR remote, which may not be origin.
    expect(updateMessage('main')).toContain('started merging the fetched main into this branch');
    // While it runs, "It is merged" is refused too.
    expect(transition(job, { type: 'PrMerged' }, T1).rejected).toBe('update is on the job: wait for it to end');
    // Its session is its own: the builder's is kept for the PR.
    const s = drive(job, started('update', 'U')).job;
    expect(s.stepSessionId).toBe('U');
    expect(s.sessions).toEqual({ author: 'A', builder: 'B' });
  });

  it("moves the card to Building as the update starts, and back to the PR, with the time reset, once it's pushed", () => {
    const T2 = '2026-12-11T09:10:00.000Z';
    const T3 = '2026-12-11T09:20:00.000Z';
    const atOpen = atPr('conflicts');
    expect(atOpen.stage).toBe('pr');
    const bringing = transition(atOpen, { type: 'BringUpToDate' }, T2);
    expect(bringing.job).toMatchObject({ stage: 'building', step: 'update', running: true, stageSince: T2 });
    const running = drive(bringing.job, started('update', 'U')).job;
    const ended = transition(running, updateFinished({ mergeDone: true, pushed: true }), T3);
    expect(ended.job).toMatchObject({ stage: 'pr', step: null, running: false, stageSince: T3 });
    expect(ended.effects).toContainEqual({ type: 'ReadPrMerge' });
  });

  it('Merge and It is merged say the update is on the job while it runs in Building, not that no PR is open', () => {
    const running = drive(atPr('conflicts'), { type: 'BringUpToDate' }).job;
    expect(running.stage).toBe('building');
    expect(transition(running, { type: 'MergePr' }, T1).rejected).toBe('update is on the job: wait for it to end');
    const stopped = drive(running, started('update', 'U'), updateFinished({ mergeDone: false })).job;
    expect(transition(stopped, { type: 'PrMerged' }, T1).rejected).toBe('update is on the job: wait for it to end');
    expect(transition(stopped, { type: 'BringUpToDate' }, T1).rejected).toBe('update is on the job: wait for it to end');
  });

  it('refuses Bring up to date with no PR, off the PR, while a step runs, or when the PR does not conflict', () => {
    const bring: JobEvent = { type: 'BringUpToDate' };
    expect(transition(newJob(), bring, T1).rejected).toBe('no PR is open');
    expect(transition(drive(newJob(), ...built).job, bring, T1).rejected).toBe('no PR is open');
    const running = drive(atPr('conflicts'), bring).job;
    expect(transition(running, bring, T1).rejected).toBe('update is on the job: wait for it to end');
    expect(transition(atPr('mergeable'), bring, T1).rejected).toBe("the PR doesn't conflict with main, by the last read");
    expect(transition(atPr('unknown'), bring, T1).rejected).toBe("the PR doesn't conflict with main, by the last read");
    expect(transition(atPr(null), bring, T1).rejected).toBe("the PR doesn't conflict with main, by the last read");
  });

  it('a finished, pushed update goes back to the open PR with no step, and reads it again', () => {
    const { job, effects } = drive(atPr('conflicts'), { type: 'BringUpToDate' }, started('update', 'U'), updateFinished({ mergeDone: true, pushed: true }));
    expect(job).toMatchObject({ stage: 'pr', step: null, running: false, stepSessionId: null, prMerge: null, waiting: null, stopped: null });
    expect(effects).toContainEqual({ type: 'ReadPrMerge' });
    expect(waitsOnYou(job)).toBe(false);
    // Back at the PR, it can be read again and marked merged.
    expect(drive(job, { type: 'PrMergeRead', state: 'mergeable', files: [] }, { type: 'PrMerged' }).job.stage).toBe('done');
  });

  it('an update that ends without a finished merge, or without the push, stops and says nothing was pushed', () => {
    const updating = [{ type: 'BringUpToDate' }, started('update', 'U')] as JobEvent[];
    const unmerged = drive(atPr('conflicts'), ...updating, updateFinished({ mergeDone: false })).job;
    expect(unmerged.stopped?.reason).toBe('the update ended without finishing the merge with main: nothing was pushed');
    // It stays in Building, its own step on the job, so Leave it as it was is offered.
    expect(unmerged).toMatchObject({ stage: 'building', step: 'update', running: false });
    expect(prViewOf(unmerged).leaveUpdate).toBe(true);
    const unpushed = drive(atPr('conflicts'), ...updating, updateFinished({ mergeDone: true })).job;
    expect(unpushed.stopped?.reason).toBe('the merge with main is committed but was not pushed');
    expect(unpushed).toMatchObject({ stage: 'building', step: 'update', running: false });
    expect(prViewOf(unpushed).leaveUpdate).toBe(true);
  });

  it("a question waits on Nick, and the answer resumes the update's own session", () => {
    const asked = drive(atPr('conflicts'), { type: 'BringUpToDate' }, started('update', 'U'),
      { type: 'StepEnded', step: 'update', outcome: { kind: 'question', text: 'Which greeting wins?' } }).job;
    expect(asked).toMatchObject({ stage: 'building', step: 'update', running: false, waiting: { kind: 'question', text: 'Which greeting wins?' } });
    expect(prViewOf(asked).leaveUpdate).toBe(true);
    expect(waitsOnYou(asked)).toBe(true);
    const { job, effects } = drive(asked, { type: 'QuestionAnswered', answer: "the job's" });
    expect(job.running).toBe(true);
    expect(effects).toEqual([{ type: 'RunStep', step: 'update', session: { mode: 'resume', sessionId: 'U' }, message: "the job's" }]);
  });

  it('Resume, AppRestarted, Interrupted and Cancel treat the update as they treat fix', () => {
    const running = drive(atPr('conflicts'), { type: 'BringUpToDate' }, started('update', 'U')).job;
    const restarted = drive(running, { type: 'AppRestarted' });
    expect(restarted.job).toMatchObject({ stage: 'building', step: 'update', running: true });
    expect(restarted.effects).toEqual([
      { type: 'RunStep', step: 'update', session: { mode: 'resume', sessionId: 'U' }, message: 'The app restarted while this step was running. Carry on and finish the step.' },
    ]);
    const interrupted = drive(running, { type: 'Interrupted' }).job;
    expect(interrupted.stopped?.reason).toBe('Interrupted while update was running');
    const resumed = drive(interrupted, { type: 'Resume' });
    expect(resumed.effects[0]).toMatchObject({ type: 'RunStep', step: 'update', session: { mode: 'resume', sessionId: 'U' } });
    expect(resumed.job).toMatchObject({ stage: 'building', step: 'update', running: true });
    // A stopped update saved at the PR, before the update ran in Building, resumes in Building too.
    const savedAtPr = { ...interrupted, stage: 'pr' as const };
    expect(drive(savedAtPr, { type: 'Resume' }).job).toMatchObject({ stage: 'building', step: 'update', running: true });
    const failed = drive(running, { type: 'StepEnded', step: 'update', outcome: { kind: 'failed', reason: 'boom' } }).job;
    expect(failed.stopped?.reason).toBe('update failed: boom');
    const cancelled = drive(running, { type: 'Cancel' });
    expect(cancelled.job).toMatchObject({ stage: 'done', closed: { reason: 'cancelled by Nick' }, prMerge: null });
    expect(cancelled.effects[0]).toEqual({ type: 'CloseJob', approvals: [] });
  });

  it('Leave it as it was undoes the merge in the worktree, goes back to the PR still conflicting, and reads it again', () => {
    const asked = drive(atPr('conflicts'), { type: 'BringUpToDate' }, started('update', 'U'),
      { type: 'StepEnded', step: 'update', outcome: { kind: 'question', text: 'Which?' } }).job;
    // The app undoes it as its own step: the job is back at the PR only once the branch is back where it was.
    const leaving = drive(asked, { type: 'LeaveUpdate' });
    expect(leaving.job).toMatchObject({ stage: 'pr', step: 'leave-update', running: true, waiting: null, stopped: null });
    expect(leaving.effects).toEqual([{ type: 'AbortMerge' }]);
    expect(transition(leaving.job, { type: 'BringUpToDate' }, T1).rejected).toBe('leave-update is on the job: wait for it to end');
    expect(transition(leaving.job, { type: 'PrMerged' }, T1).rejected).toBe('leave-update is on the job: wait for it to end');
    expect(asked.stage).toBe('building');
    const { job, effects } = drive(leaving.job, finished('leave-update'));
    expect(job).toMatchObject({ stage: 'pr', step: null, running: false, waiting: null, stopped: null, prMerge: { state: 'conflicts' } });
    expect(effects).toContainEqual({ type: 'ReadPrMerge' });
    expect(effects.some((e) => e.type === 'RunStep')).toBe(false);
    // An undo the app stopped during runs again on a restart, or on Resume once it failed.
    expect(drive(leaving.job, { type: 'AppRestarted' }).effects).toEqual([{ type: 'AbortMerge' }]);
    const failed = drive(leaving.job, { type: 'StepEnded', step: 'leave-update', outcome: { kind: 'failed', reason: 'moved' } }).job;
    expect(failed.stopped?.reason).toBe('leave-update failed: moved');
    expect(drive(failed, { type: 'Resume' }).effects).toEqual([{ type: 'AbortMerge' }]);
    const stopped = drive(atPr('conflicts'), { type: 'BringUpToDate' }, started('update', 'U'), updateFinished({ mergeDone: false })).job;
    expect(drive(stopped, { type: 'LeaveUpdate' }).job.stage).toBe('pr');
    const left = drive(stopped, { type: 'LeaveUpdate' }, finished('leave-update'));
    expect(left.job).toMatchObject({ stage: 'pr', step: null });
    expect(left.effects).toContainEqual({ type: 'ReadPrMerge' });
    // Not while it runs, and not on any other step.
    const running = drive(atPr('conflicts'), { type: 'BringUpToDate' }).job;
    expect(transition(running, { type: 'LeaveUpdate' }, T1).rejected).toBe('no Bring up to date is waiting');
    expect(transition(drive(newJob(), ...reviewedWithFindings).job, { type: 'LeaveUpdate' }, T1).rejected).toBe('no Bring up to date is waiting');
  });
});

describe('a new repo', () => {
  const spec = { name: 'demo', host: 'github', owner: 'Wardy-uk', repoKind: 'personal', starter: 'empty' } as const;
  const asking: CreateRemoteWait = { kind: 'create-remote', state: 'asking', error: null, ...spec };
  const newRepoJob = (waiting: Wait = asking, id = 'job-1'): Job =>
    newJob({ id, kind: 'build', ticketKey: null, request: 'Build a thing', repoPath: 'C:/data/work/repos/demo', waiting });
  const yes: JobEvent = { type: 'CreateRemoteAnswered', yes: true };
  const no: JobEvent = { type: 'CreateRemoteAnswered', yes: false };

  it('starts waiting on the card, which asks before anything remote is made, and the scheduler does not start it', () => {
    const job = newRepoJob();
    expect(job.stage).toBe('queued');
    expect(waitsOnYou(job)).toBe(true);
    expect(describeWait(job.waiting as Wait)).toBe('Create Wardy-uk/demo on GitHub (private) and push main?');
    expect(jobsToStart([job, newJob({ id: 'other' })], 3).map((j) => j.id)).toEqual(['other']);
    expect(transition(job, { type: 'SlotGranted' }, T1).rejected).toBe('job is not waiting for a slot');
  });

  it('Yes makes the remote; once it is made the wait clears and the job is queued for a slot', () => {
    const creating = drive(newRepoJob(), yes);
    expect(creating.effects).toEqual([{ type: 'CreateRemote' }]);
    expect(creating.job.waiting).toEqual({ ...asking, state: 'creating' });
    expect(jobsToStart([creating.job])).toEqual([]);
    const made = drive(creating.job, { type: 'RemoteCreated', ok: true });
    expect(made.job.waiting).toBeNull();
    expect(made.job.stage).toBe('queued');
    expect(waitsOnYou(made.job)).toBe(false);
    expect(jobsToStart([made.job]).map((j) => j.id)).toEqual(['job-1']);
    expect(drive(made.job, { type: 'SlotGranted' }).effects[0]).toMatchObject({ type: 'RunStep', step: 'understand' });
  });

  it('No ends the job, keeping the local repo, with nothing made remote', () => {
    const { job, effects } = drive(newRepoJob(), no);
    expect(job.stage).toBe('done');
    expect(job.closed?.reason).toBe('kept the local repo at C:/data/work/repos/demo; nothing was made on GitHub');
    expect(effects.map((e) => e.type)).toEqual(['CloseJob', 'Notify']);
    expect(waitsOnYou(job)).toBe(false);
  });

  it('a failed try keeps the card, with why, and Yes tries again', () => {
    const failed = drive(newRepoJob(), yes, { type: 'RemoteCreated', ok: false, error: 'gh: name already exists' });
    expect(failed.job.waiting).toEqual({ ...asking, state: 'failed', error: 'gh: name already exists' });
    expect(waitsOnYou(failed.job)).toBe(true);
    expect(jobsToStart([failed.job])).toEqual([]);
    const again = drive(failed.job, yes);
    expect(again.effects).toEqual([{ type: 'CreateRemote' }]);
    expect(again.job.waiting).toEqual({ ...asking, state: 'creating' });
  });

  it('takes the answer only while the card is on the job, and not while the remote is being made', () => {
    const plain = newJob();
    expect(transition(plain, yes, T1).rejected).toBe('no new repo is waiting on its remote');
    const question = drive(plain, { type: 'SlotGranted' }, started('understand', 'A'), {
      type: 'StepEnded',
      step: 'understand',
      outcome: { kind: 'question', text: 'q' },
    }).job;
    expect(transition(question, no, T1).rejected).toBe('no new repo is waiting on its remote');
    const creating = drive(newRepoJob(), yes).job;
    expect(transition(creating, yes, T1).rejected).toBe('the remote is already being made');
    expect(transition(creating, no, T1).rejected).toBe('the remote is already being made');
    const closed = drive(newRepoJob(), no).job;
    expect(transition(closed, yes, T1).rejected).toBe('no new repo is waiting on its remote');
  });

  it('takes RemoteCreated only while the remote is being made', () => {
    expect(transition(newRepoJob(), { type: 'RemoteCreated', ok: true }, T1).rejected).toBe('no remote is being made');
    expect(transition(newJob(), { type: 'RemoteCreated', ok: true }, T1).rejected).toBe('no remote is being made');
  });

  it('a restart while the remote was being made hands it back as failed, for Nick to check, then Yes', () => {
    const creating = drive(newRepoJob(), yes).job;
    for (const type of ['AppRestarted', 'Interrupted'] as const) {
      const { job, effects } = drive(creating, { type });
      expect(job.waiting).toMatchObject({ kind: 'create-remote', state: 'failed' });
      expect((job.waiting as CreateRemoteWait).error).toContain('check GitHub, then Yes');
      expect(effects).toEqual([]);
    }
  });

  it('Cancel ends it before the remote is made, but not while it is being made; the base stays main', () => {
    expect(drive(newRepoJob(), { type: 'Cancel' }).job.closed?.reason).toBe('cancelled by Nick');
    const creating = drive(newRepoJob(), yes).job;
    expect(transition(creating, { type: 'Cancel' }, T1).rejected).toBe('the remote is being made: cancel once that ends');
    expect(transition(newRepoJob(), { type: 'BaseChanged', branch: 'develop' }, T1).rejected).toContain('only main');
  });

  it('names Azure DevOps and the project for an Azure DevOps repo', () => {
    const ado = newRepoJob({ ...asking, host: 'azure-devops', owner: 'nurtur/BYM' });
    expect(describeWait(ado.waiting as Wait)).toBe('Create BYM/demo on Azure DevOps and push main?');
    expect(drive(ado, no).job.closed?.reason).toContain('nothing was made on Azure DevOps');
  });

  it('does not wait on Nick while the app is making the remote', () => {
    const creating = drive(newRepoJob(), yes).job;
    expect(creating.waiting).toMatchObject({ kind: 'create-remote', state: 'creating' });
    expect(waitsOnYou(creating)).toBe(false);
  });

  it('No after a failed try does not say nothing was made remote: the remote may be there', () => {
    // gh made the repo, then the push failed: the card is back as failed, and Nick answers No.
    const failed = drive(newRepoJob(), yes, { type: 'RemoteCreated', ok: false, error: 'git push: connection reset' }).job;
    expect(drive(failed, no).job.closed?.reason).not.toContain('nothing was made');
    // Likewise after a restart mid-create, which hands the card back as failed.
    const restarted = drive(newRepoJob(), yes, { type: 'AppRestarted' }).job;
    expect(drive(restarted, no).job.closed?.reason).not.toContain('nothing was made');
  });
});

describe('deploying after the merge', () => {
  const awaitingPr = [...built, started('review', 'C'), finished('review', { findingsExists: true, openFindings: 0 })];
  const prOpened = [...awaitingPr, { type: 'OpenPrApproved' }, finished('open-pr', { prUrl: 'https://github.com/x/y/pull/1' })] as JobEvent[];
  const SHA = '1a2b3c4d5e6f708192a3b4c5d6e7f80912a3b4c5';
  const T2 = '2026-12-11T10:00:00.000Z';
  /** A build job (no Jira writes) merged. */
  const merged = (): Job => drive(newJob({ kind: 'build', ticketKey: null }), ...prOpened, { type: 'PrMerged', sha: SHA }).job;
  const planned = (mode: 'auto' | 'card' | 'none', extra: Partial<Extract<JobEvent, { type: 'DeployPlanned' }>> = {}): JobEvent => ({
    type: 'DeployPlanned',
    mode,
    repo: 'scratch',
    sha: SHA,
    restart: false,
    lines: ['ff-trunk main → 1a2b3c4', 'run bash deploy.sh 1a2b3c4', 'run echo done'],
    ...extra,
  });
  const step = (state: 'pending' | 'running' | 'ok' | 'failed', line: string, output: string | null = null) => ({ line, state, output });
  const allOk = [step('ok', 'ff-trunk main → 1a2b3c4'), step('ok', 'run bash deploy.sh 1a2b3c4'), step('ok', 'run echo done')];
  const failedAt2 = [step('ok', 'ff-trunk main → 1a2b3c4'), step('failed', 'run bash deploy.sh 1a2b3c4', 'boom\nexit 1'), step('pending', 'run echo done')];
  const ended = (ok: boolean): JobEvent => ({
    type: 'DeployEnded',
    ok,
    steps: ok ? allOk : failedAt2,
    sha: SHA,
    log: 'C:/data/logs/deploy-job-1-1.log',
    error: ok ? null : 'run bash deploy.sh 1a2b3c4 failed',
  });

  it('the merge, with or without its sha, moves to Done at the time passed in and asks the runner to plan the deploy', () => {
    const before = drive(newJob({ kind: 'build', ticketKey: null }), ...prOpened).job;
    const seen = transition(before, { type: 'PrMerged', sha: SHA }, T2);
    expect(seen.job).toMatchObject({ stage: 'done', stageSince: T2, closed: null, deploy: null });
    expect(seen.effects).toEqual([{ type: 'PlanDeploy', sha: SHA }, { type: 'MirrorTrunk' }]);
    expect(transition(before, { type: 'PrMerged' }, T2).effects).toEqual([{ type: 'PlanDeploy', sha: null }, { type: 'MirrorTrunk' }]);
    // A ticket job's merged Jira read still comes, as before.
    const ticket = drive(newJob(), ...prOpened, { type: 'JiraWritesProposed', moment: 'pr', writes: [] }, { type: 'PrMerged', sha: SHA });
    expect(ticket.effects).toEqual([{ type: 'ProposeJira', moment: 'merged' }, { type: 'PlanDeploy', sha: SHA }, { type: 'MirrorTrunk' }]);
  });

  it('takes nothing but a sha as the merge commit', () => {
    const before = drive(newJob({ kind: 'build', ticketKey: null }), ...prOpened).job;
    expect(transition(before, { type: 'PrMerged', sha: 'main && echo x' }, T1).rejected).toBe('main && echo x is not a commit sha');
    expect(transition(merged(), planned('auto', { sha: 'abc; echo' }), T1).rejected).toBe('abc; echo is not a commit sha');
  });

  it('auto: deploys at once, and nothing waits on Nick while it runs or once it is done', () => {
    const t = transition(merged(), planned('auto'), T2);
    expect(t.job.deploy).toMatchObject({ state: 'running', sha: SHA, repo: 'scratch', error: null });
    expect(t.job.deploy?.steps.map((s) => s.state)).toEqual(['pending', 'pending', 'pending']);
    expect(t.effects).toEqual([{ type: 'Deploy', sha: SHA }]);
    expect(waitsOnYou(t.job)).toBe(false);
    const done = drive(t.job, ended(true)).job;
    expect(done.deploy).toMatchObject({ state: 'done', steps: allOk, log: 'C:/data/logs/deploy-job-1-1.log' });
    expect(waitsOnYou(done)).toBe(false);
  });

  it('card: asks "Deploy <7> of <repo>?" with nothing run; Yes runs it; Not now stops waiting and Yes still runs it later', () => {
    const t = transition(merged(), planned('card'), T2);
    expect(t.job.deploy?.state).toBe('asking');
    expect(t.effects.some((e) => e.type === 'Deploy')).toBe(false);
    expect(waitsOnYou(t.job)).toBe(true);
    expect(deployQuestion(t.job.deploy as Deploy)).toBe('Deploy 1a2b3c4 of scratch?');

    const yes = drive(t.job, { type: 'DeployAnswered', choice: 'yes' });
    expect(yes.job.deploy?.state).toBe('running');
    expect(yes.effects).toEqual([{ type: 'Deploy', sha: SHA }]);
    expect(waitsOnYou(yes.job)).toBe(false);

    const notNow = drive(t.job, { type: 'DeployAnswered', choice: 'not-now' });
    expect(notNow.job.deploy?.state).toBe('not-now');
    expect(notNow.effects.some((e) => e.type === 'Deploy')).toBe(false);
    expect(waitsOnYou(notNow.job)).toBe(false);
    const later = drive(notNow.job, { type: 'DeployAnswered', choice: 'yes' });
    expect(later.effects).toEqual([{ type: 'Deploy', sha: SHA }]);
  });

  it('a recipe ending in restart-self asks "Restart ARIADNE with <7>?"', () => {
    const lines = ['ff-trunk main → 1a2b3c4', 'restart-self: restart ARIADNE with 1a2b3c4'];
    const t = transition(merged(), planned('card', { repo: 'ariadne', restart: true, lines }), T2);
    expect(deployQuestion(t.job.deploy as Deploy)).toBe('Restart ARIADNE with 1a2b3c4?');
  });

  it('Force restart now on the restart card runs the deploy with force; a plain Yes or Retry afterwards does not', () => {
    const lines = ['ff-trunk main → 1a2b3c4', 'restart-self: restart ARIADNE with 1a2b3c4'];
    const asking = transition(merged(), planned('card', { repo: 'ariadne', restart: true, lines }), T2).job;
    expect(asking.deploy?.force ?? false).toBe(false);
    const forced = drive(asking, { type: 'DeployAnswered', choice: 'yes', force: true });
    expect(forced.job.deploy).toMatchObject({ state: 'running', force: true });
    expect(forced.effects).toEqual([{ type: 'Deploy', sha: SHA }]);
    // The attempt fails and Nick retries with a plain Yes: the earlier force doesn't carry over.
    const failed = drive(forced.job, ended(false)).job;
    const retry = drive(failed, { type: 'DeployAnswered', choice: 'yes' });
    expect(retry.job.deploy).toMatchObject({ state: 'running', force: false });
    expect(retry.effects).toEqual([{ type: 'Deploy', sha: SHA }]);
    // A plain Yes on the asking card is not forced either.
    expect(drive(asking, { type: 'DeployAnswered', choice: 'yes' }).job.deploy?.force).toBe(false);
  });

  it('an installed copy: a restart recipe is not offered, and the job says it ships in the next release', () => {
    const t = transition(merged(), planned('none', { sha: null, lines: [], restart: true, byRelease: true }), T2);
    expect(t.job.deploy).toMatchObject({ state: 'none', steps: [], byRelease: true });
    expect(t.effects).toHaveLength(1);
    expect(t.effects[0]).toMatchObject({ type: 'Notify', text: expect.stringContaining('ships in the next release') });
    expect(waitsOnYou(t.job)).toBe(false);
    expect(transition(t.job, { type: 'DeployAnswered', choice: 'yes' }, T1).rejected).toBe(SHIPS_IN_NEXT_RELEASE);
  });

  it('a deploy blocked by the checkout: the warning clears on a re-check, and a failed one turns back into the plain question', () => {
    const asking = transition(merged(), planned('card'), T2).job;
    const warned = transition(asking, { type: 'DeployChecked', warning: "the local live has 1 commit origin/live doesn't" }, T2);
    expect(warned.job.deploy?.warning).toContain('1 commit');
    const cleared = transition(warned.job, { type: 'DeployChecked', warning: null }, T2);
    expect(cleared.job.deploy?.warning ?? null).toBeNull();
    expect(cleared.effects[0]).toMatchObject({ type: 'Notify', text: expect.stringContaining('checkout is clear') });
    // Nothing to say when it was never warned.
    expect(transition(asking, { type: 'DeployChecked', warning: null }, T2).effects).toEqual([]);

    const running = drive(asking, { type: 'DeployAnswered', choice: 'yes' }).job;
    const blocked: JobEvent = { ...(ended(false) as Extract<JobEvent, { type: 'DeployEnded' }>), steps: [step('failed', 'ff-trunk main → 1a2b3c4', 'x'), step('pending', 'b'), step('pending', 'c')], error: 'the local live has 1 commit', checkoutBlocked: true };
    const failed = drive(running, blocked).job;
    expect(failed.deploy).toMatchObject({ state: 'failed', checkoutBlocked: true });
    const back = transition(failed, { type: 'DeployUnblocked' }, T2);
    expect(back.rejected).toBeNull();
    expect(back.job.deploy).toMatchObject({ state: 'asking', error: null, checkoutBlocked: false, warning: null });
    expect(back.job.deploy?.steps.every((s) => s.state === 'pending' && s.output === null)).toBe(true);
    expect(back.effects[0]).toMatchObject({ type: 'Notify', text: expect.stringContaining('checkout is clear') });
    expect(waitsOnYou(back.job)).toBe(true);
    // Only a deploy that failed on the checkout turns back; any other failure stays failed.
    const other = drive(running, ended(false)).job;
    expect(transition(other, { type: 'DeployUnblocked' }, T2).rejected).toMatch(/no deploy is blocked/);
    expect(transition(asking, { type: 'DeployUnblocked' }, T2).rejected).toMatch(/no deploy is blocked/);
  });

  it('no recipe: says so on the job, runs nothing and waits on nobody', () => {
    const t = transition(merged(), planned('none', { sha: null, lines: [] }), T2);
    expect(t.job.deploy).toMatchObject({ state: 'none', steps: [] });
    expect(t.effects).toHaveLength(1);
    expect(t.effects[0]).toMatchObject({ type: 'Notify', text: expect.stringContaining('no deploy recipe for scratch: nothing deployed') });
    expect(waitsOnYou(t.job)).toBe(false);
    expect(transition(t.job, { type: 'DeployAnswered', choice: 'yes' }, T1).rejected).toBe(noRecipe('scratch'));
  });

  it('a plan that failed (settings, or the merge commit unreadable) waits on Nick with why', () => {
    const t = transition(merged(), planned('auto', { sha: null, error: "couldn't read the merge commit from the PR: gh failed" }), T2);
    expect(t.job.deploy).toMatchObject({ state: 'failed', error: "couldn't read the merge commit from the PR: gh failed" });
    expect(t.effects.some((e) => e.type === 'Deploy')).toBe(false);
    expect(waitsOnYou(t.job)).toBe(true);
    expect(drive(t.job, { type: 'DeployAnswered', choice: 'yes' }).effects).toEqual([{ type: 'Deploy', sha: null }]);
  });

  it('a failed run keeps its steps, output and log and waits; Retry runs from the first step; a pass stops the wait', () => {
    const running = drive(merged(), planned('auto')).job;
    const failed = drive(running, ended(false)).job;
    expect(failed.deploy).toMatchObject({ state: 'failed', steps: failedAt2, log: 'C:/data/logs/deploy-job-1-1.log', error: 'run bash deploy.sh 1a2b3c4 failed' });
    expect(waitsOnYou(failed)).toBe(true);
    const retry = drive(failed, { type: 'DeployAnswered', choice: 'yes' });
    expect(retry.effects).toEqual([{ type: 'Deploy', sha: SHA }]);
    expect(retry.job.deploy?.steps.map((s) => [s.state, s.output])).toEqual([['pending', null], ['pending', null], ['pending', null]]);
    expect(waitsOnYou(drive(retry.job, ended(true)).job)).toBe(false);
    // Not now from a failure stops the wait too.
    expect(waitsOnYou(drive(failed, { type: 'DeployAnswered', choice: 'not-now' }).job)).toBe(false);
  });

  it('progress records the steps and the count restart-self waits on, only while running', () => {
    const running = drive(merged(), planned('auto')).job;
    const progress: JobEvent = { type: 'DeployProgress', steps: [step('ok', 'a'), step('running', 'b')], waitingFor: 2, sha: SHA, log: 'L' };
    const t = transition(running, progress, T2);
    expect(t.job.deploy).toMatchObject({ state: 'running', waitingFor: 2, log: 'L', steps: [step('ok', 'a'), step('running', 'b')] });
    expect(t.effects).toEqual([]);
    expect(transition(drive(running, ended(true)).job, progress, T2).rejected).toBe('no deploy is running');
  });

  it('a warning from the checkout check shows on the card, and goes when the deploy starts', () => {
    const asking = drive(merged(), planned('card')).job;
    const warned = transition(asking, { type: 'DeployChecked', warning: 'local changes in a.md: undo them' }, T2);
    expect(warned.job.deploy).toMatchObject({ state: 'asking', warning: 'local changes in a.md: undo them' });
    expect(warned.effects).toEqual([]);
    expect(waitsOnYou(warned.job)).toBe(true);
    const started = drive(warned.job, { type: 'DeployAnswered', choice: 'yes' }).job;
    expect(started.deploy?.warning ?? null).toBeNull();
    // Put off, it keeps the warning for Deploy now.
    expect(drive(warned.job, { type: 'DeployAnswered', choice: 'not-now' }).job.deploy?.warning).toBe('local changes in a.md: undo them');
  });

  it('a checkout warning that arrives late is refused: nothing is waiting, or the deploy has begun', () => {
    const warn: JobEvent = { type: 'DeployChecked', warning: 'x' };
    expect(transition(merged(), warn, T1).rejected).toBe('no deploy is waiting for a check');
    const running = drive(merged(), planned('auto')).job;
    expect(transition(running, warn, T1).rejected).toBe('no deploy is waiting for a check');
    expect(transition(drive(running, ended(true)).job, warn, T1).rejected).toBe('no deploy is waiting for a check');
  });

  it('refuses answers that no longer apply', () => {
    const running = drive(merged(), planned('auto')).job;
    expect(transition(running, { type: 'DeployAnswered', choice: 'yes' }, T1).rejected).toBe('the deploy is already running');
    expect(transition(drive(running, ended(true)).job, { type: 'DeployAnswered', choice: 'yes' }, T1).rejected).toBe('it is already deployed');
    expect(transition(merged(), { type: 'DeployAnswered', choice: 'yes' }, T1).rejected).toBe('no deploy is waiting');
    expect(transition(merged(), ended(true), T1).rejected).toBe('no deploy is running');
    // Planned once only, and only for a merged job.
    expect(transition(running, planned('card'), T1).rejected).not.toBeNull();
    expect(transition(newJob(), planned('card'), T1).rejected).not.toBeNull();
    const cleared = drive(merged(), { type: 'Clear' }).job;
    expect(transition(cleared, planned('card'), T1).rejected).toBe('the job was cleared before its deploy was planned: nothing deployed');
  });

  it('a deploy running when the app stopped is handed back to Nick as failed, to check and retry', () => {
    const progress: JobEvent = { type: 'DeployProgress', steps: [step('ok', 'a'), step('running', 'b')], waitingFor: null, sha: SHA, log: 'L' };
    const running = drive(merged(), planned('auto'), progress).job;
    for (const event of [{ type: 'AppRestarted' }, { type: 'Interrupted' }] as JobEvent[]) {
      const after = transition(running, event, T2).job;
      expect(after.deploy).toMatchObject({ state: 'failed', error: DEPLOY_INTERRUPTED, steps: [step('ok', 'a'), step('failed', 'b')] });
      expect(waitsOnYou(after)).toBe(true);
    }
  });

  describe('a held restart', () => {
    const restartPlan = planned('auto', { repo: 'ariadne', restart: true, lines: ['restart'] });
    const waiting = (n: number | null): JobEvent => ({ type: 'DeployProgress', steps: [step('running', 'restart')], waitingFor: n, sha: SHA, log: 'L2' });

    it('keeps when the hold began, while it waits, and clears it once it stops waiting', () => {
      const running = drive(merged(), restartPlan).job;
      expect(running.deploy).toMatchObject({ heldSince: null, log: null, alreadyRunning: false });
      const held = transition(running, waiting(2), T1).job;
      expect(restartHeld(held.deploy)).toBe(true);
      expect(held.deploy?.heldSince).toBe(T1);
      expect(transition(held, waiting(1), T2).job.deploy?.heldSince).toBe(T1);
      const restarting = transition(held, waiting(0), T2).job;
      expect(restarting.deploy).toMatchObject({ waitingFor: 0, heldSince: null });
      expect(restartHeld(restarting.deploy)).toBe(false);
    });

    it('Not now ends the hold: not deployed, nothing waits on Nick, and Deploy now runs it again', () => {
      const held = drive(merged(), restartPlan, waiting(1)).job;
      const t = transition(held, { type: 'DeployAnswered', choice: 'not-now' }, T2);
      expect(t.rejected).toBeNull();
      expect(t.job.deploy).toMatchObject({ state: 'not-now', waitingFor: null, heldSince: null, steps: [step('pending', 'restart')] });
      expect(t.effects[0]).toEqual({ type: 'EndHold' });
      expect(waitsOnYou(t.job)).toBe(false);
      // The deploy's own end, arriving after, changes nothing.
      expect(transition(t.job, ended(false), T2).rejected).toBe('no deploy is running');
      expect(transition(t.job, { type: 'DeployAnswered', choice: 'yes' }, T2).effects).toEqual([{ type: 'Deploy', sha: SHA }]);
    });

    it('Not now is refused on a deploy running its recipe, or one that is restarting', () => {
      const running = drive(merged(), restartPlan).job;
      expect(transition(running, { type: 'DeployAnswered', choice: 'not-now' }, T2).rejected).toBe('the deploy is already running');
      const restarting = drive(running, waiting(0)).job;
      expect(transition(restarting, { type: 'DeployAnswered', choice: 'not-now' }, T2).rejected).toBe('the deploy is already running');
    });

    it('a restart not needed ends done, marked already running, with no failure', () => {
      const running = drive(merged(), restartPlan).job;
      const t = transition(running, { type: 'DeployEnded', ok: true, steps: [step('ok', 'restart')], sha: SHA, log: 'L', error: null, alreadyRunning: true }, T2);
      expect(t.job.deploy).toMatchObject({ state: 'done', alreadyRunning: true, error: null });
      expect(t.effects[0]).toMatchObject({ type: 'Notify', text: expect.stringContaining('ARIADNE already runs 1a2b3c4: no restart needed') });
      expect(waitsOnYou(t.job)).toBe(false);
    });

    it('a retry starts with no log of its own yet, so Open log never opens the last attempt meanwhile', () => {
      const failed = drive(merged(), planned('auto'), ended(false)).job;
      expect(failed.deploy?.log).not.toBeNull();
      expect(drive(failed, { type: 'DeployAnswered', choice: 'yes' }).job.deploy?.log).toBeNull();
    });
  });

  describe('Restart now stopping a step', () => {
    it('stops a running step as a stop does, keeping its session for Resume', () => {
      const running: Job = { ...newJob(), stage: 'building', step: 'build', running: true, stepSessionId: 'S1' };
      const t = transition(running, { type: 'StoppedForRestart' }, T2);
      expect(t.rejected).toBeNull();
      expect(t.job).toMatchObject({ running: false, step: 'build', stepSessionId: 'S1', stopped: { reason: STOPPED_FOR_RESTART } });
      expect(waitsOnYou(t.job)).toBe(true);
      const resumed = transition(t.job, { type: 'Resume' }, T2);
      expect(resumed.effects).toContainEqual(expect.objectContaining({ type: 'RunStep', step: 'build', session: { mode: 'resume', sessionId: 'S1' } }));
    });

    it('is refused while the PR is being opened, or with no step running', () => {
      const opening = { ...newJob(), stage: 'pr' as const, step: 'open-pr' as const, running: true };
      expect(transition(opening, { type: 'StoppedForRestart' }, T2).rejected).toBe(OPENING_PR_REFUSAL);
      expect(transition(newJob(), { type: 'StoppedForRestart' }, T2).rejected).toBe('no step is running');
    });
  });

  it('Clear and AutoClear wait while the deploy asks, runs or failed; after Not now, a finished deploy or none they clear', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const late = new Date(Date.parse(T1) + 8 * DAY).toISOString();
    const asking = drive(merged(), planned('card')).job;
    const running = drive(merged(), planned('auto')).job;
    const failed = drive(running, ended(false)).job;
    for (const job of [asking, running, failed]) {
      expect(transition(job, { type: 'Clear' }, T1).rejected).not.toBeNull();
      expect(transition(job, { type: 'Clear', anyway: true }, T1).rejected).not.toBeNull();
      expect(transition(job, { type: 'AutoClear' }, late).rejected).not.toBeNull();
    }
    expect(transition(running, { type: 'Clear' }, T1).rejected).toBe('its deploy is running: clear it once that ends');
    expect(transition(asking, { type: 'Clear' }, T1).rejected).toBe('it still waits on you: answer its deploy first');
    const notNow = drive(asking, { type: 'DeployAnswered', choice: 'not-now' }).job;
    const done = drive(running, ended(true)).job;
    const none = drive(merged(), planned('none', { lines: [] })).job;
    for (const job of [notNow, done, none]) {
      expect(transition(job, { type: 'Clear' }, T1).rejected).toBeNull();
      expect(transition(job, { type: 'AutoClear' }, late).rejected).toBeNull();
    }
  });
});

describe('a planning job', () => {
  const planning = (): Job =>
    newJob({
      kind: 'plan-phase',
      ticketKey: null,
      repoPath: '',
      baseBranch: '',
      request: 'Plan a phase of ARIADNE from C:/vault/brief.md',
      planning: { project: 'ARIADNE', brief: 'C:/vault/brief.md' },
    });
  const planned = (check: object = { planExists: true, phasePlanError: null }) => drive(planning(), { type: 'SlotGranted' }, started('plan-phase', 'P'), finished('plan-phase', check));
  const atGate = (): Job => planned().job;
  const approve: JobEvent = { type: 'PlanApproved' };

  it('runs only plan-phase, in the author session, with no Jira, branch or PR', () => {
    const t = drive(planning(), { type: 'SlotGranted' });
    expect(t.effects).toEqual([{ type: 'RunStep', step: 'plan-phase', session: { mode: 'new' }, message: null }]);
    expect(t.job.stage).toBe('plan');
    expect(drive(t.job, started('plan-phase', 'P')).job.sessions.author).toBe('P');
    expect(atGate().jiraWrites).toEqual([]);
  });

  it('waits at the phase gate when plan.md checks out', () => {
    const job = atGate();
    expect(job.waiting).toEqual({ kind: 'approve-phase', state: 'asking', error: null });
    expect(waitsOnYou(job)).toBe(true);
    expect(describeWait(job.waiting as Wait)).toBe('approve the phase plan');
  });

  it("doesn't reach the gate without plan.md, or with one that can't be added: it stops with why, and Resume tells the step", () => {
    expect(planned({ planExists: false }).job.stopped?.reason).toBe('plan-phase ended without writing plan.md');
    const bad = planned({ planExists: true, phasePlanError: 'A is already a planned job in ARIADNE: give it a new id' }).job;
    expect(bad.waiting).toBeNull();
    expect(bad.stopped?.reason).toBe("plan.md can't be added to the project: A is already a planned job in ARIADNE: give it a new id");
    const resumed = drive(bad, { type: 'Resume' });
    expect(resumed.effects[0]).toMatchObject({ type: 'RunStep', step: 'plan-phase', session: { mode: 'resume', sessionId: 'P' } });
    expect((resumed.effects[0] as { message: string }).message).toContain('A is already a planned job in ARIADNE');
  });

  it('Approve adds the phase (the app is at work, not waiting on Nick), then the job is done', () => {
    const adding = drive(atGate(), approve);
    expect(adding.effects).toEqual([{ type: 'AddPhase' }]);
    expect(adding.job.waiting).toEqual({ kind: 'approve-phase', state: 'adding', error: null });
    expect(waitsOnYou(adding.job)).toBe(false);
    expect(transition(adding.job, approve, T1).rejected).toBe('the phase is already being added');
    expect(transition(adding.job, { type: 'Cancel' }, T1).rejected).toBe('the phase is being added: cancel once that ends');
    const done = drive(adding.job, { type: 'PhaseAdded', ok: true }).job;
    expect([done.stage, done.closed, done.waiting, done.step]).toEqual(['done', null, null, null]);
    expect(waitsOnYou(done)).toBe(false);
  });

  it('a write that fails keeps the gate, failed with why; Approve tries again', () => {
    const failed = drive(atGate(), approve, { type: 'PhaseAdded', ok: false, error: 'B is already a planned job in ARIADNE' }).job;
    expect(failed.waiting).toEqual({ kind: 'approve-phase', state: 'failed', error: 'B is already a planned job in ARIADNE' });
    expect(waitsOnYou(failed)).toBe(true);
    expect(failed.stage).toBe('plan');
    expect(drive(failed, approve).effects).toEqual([{ type: 'AddPhase' }]);
  });

  it('a restart while adding hands the gate back as failed, to approve again', () => {
    for (const type of ['AppRestarted', 'Interrupted'] as const) {
      const job = drive(atGate(), approve, { type }).job;
      expect(job.waiting).toEqual({ kind: 'approve-phase', state: 'failed', error: 'the app restarted while adding the phase: Approve to try again' });
    }
  });

  it('Send back reruns plan-phase on the same session with the note, and it returns to the gate', () => {
    const back = drive(atGate(), { type: 'PlanRejected', feedback: 'Put C0 behind the NOVA add-repo step' });
    expect(back.effects).toEqual([{ type: 'RunStep', step: 'plan-phase', session: { mode: 'resume', sessionId: 'P' }, message: 'Put C0 behind the NOVA add-repo step' }]);
    expect(back.job.running).toBe(true);
    const again = drive(back.job, finished('plan-phase', { planExists: true, phasePlanError: null })).job;
    expect(again.waiting).toEqual({ kind: 'approve-phase', state: 'asking', error: null });
  });

  it('refuses Send back with an empty note, or while the phase is being added', () => {
    expect(transition(atGate(), { type: 'PlanRejected', feedback: '  ' }, T1).rejected).toBe('say what to change: the note goes to the planning step');
    const adding = drive(atGate(), approve).job;
    expect(transition(adding, { type: 'PlanRejected', feedback: 'x' }, T1).rejected).toBe('the phase is being added: send it back once that ends');
  });

  it('has no base to change', () => {
    expect(transition(planning(), { type: 'BaseChanged', branch: 'dev' }, T1).rejected).toBe('a planning job has no repo, so no base');
  });
});

describe("a planned job's questions, asked before it starts", () => {
  const waiting = (): Job =>
    newJob({ kind: 'build', ticketKey: null, request: 'Do C4\n\nDone when: it renders', waiting: { kind: 'question', text: 'Before C4 starts: which three?' } });

  it('the scheduler does not start it until answered', () => {
    expect(jobsToStart([waiting()], 3)).toEqual([]);
    expect(waitsOnYou(waiting())).toBe(true);
  });

  it('answering puts the answer into its request and queues it, with nothing run yet', () => {
    const t = drive(waiting(), { type: 'QuestionAnswered', answer: 'Nick, Sam and Lee' });
    expect(t.job.request).toBe("Do C4\n\nDone when: it renders\n\nNick's answers before the start:\nNick, Sam and Lee");
    expect([t.job.waiting, t.job.stage, t.job.step, t.job.running]).toEqual([null, 'queued', null, false]);
    expect(t.effects.map((e) => e.type)).toEqual(['Notify']);
    expect(jobsToStart([t.job], 3)).toHaveLength(1);
    expect(drive(t.job, { type: 'SlotGranted' }).effects[0]).toMatchObject({ type: 'RunStep', step: 'understand' });
  });

  it('refuses an empty answer', () => {
    expect(transition(waiting(), { type: 'QuestionAnswered', answer: ' ' }, T1).rejected).toBe('the answer is empty');
  });
});
