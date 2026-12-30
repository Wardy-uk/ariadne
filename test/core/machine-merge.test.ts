// The machine's side of Merge from ARIADNE: Nick's Merge, the merge's end, Merge when checks pass, and that nothing
// but Nick's answers (and a read of a job he armed) ever starts a merge.

import { describe, expect, it } from 'vitest';
import { type Job, type PrChecks, type PrMerge, createJob, waitsOnYou } from '../../src/core/job.js';
import { type Effect, type JobEvent, MERGE_FAILED, MERGE_GAVE_UP, transition } from '../../src/core/machine.js';

const T0 = '2026-12-12T09:00:00.000Z';
const T1 = '2026-12-12T09:05:00.000Z';
const PR = 'https://github.com/Wardy-uk/work-loop/pull/20';
const SHA = 'a'.repeat(40);

const checks = (over: Partial<PrChecks> = {}): PrChecks => ({ total: 3, passed: 3, pending: [], failed: [], ...over });
const read = (over: Partial<PrMerge> = {}): PrMerge => ({ state: 'mergeable', files: [], at: T0, pr: 'open', checks: checks(), ...over });
const PENDING = read({ checks: checks({ passed: 2, pending: ['test'] }) });

/** A ticket job at its open PR, last read as `prMerge`. */
function atPr(prMerge: PrMerge | null = read(), over: Partial<Job> = {}): Job {
  return {
    ...createJob({ id: 'job-1', request: 'Read ND-20 and fix it', kind: 'ticket', ticketKey: 'ND-20', repoPath: 'C:/repo', baseBranch: 'main' }, T0),
    stage: 'pr',
    prUrl: PR,
    prOpenedAt: T0,
    prMerge,
    ...over,
  };
}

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

const merges = (effects: Effect[]): boolean => effects.some((e) => e.type === 'MergePr');
const notes = (effects: Effect[]): string[] => effects.flatMap((e) => (e.type === 'Notify' ? [e.text] : []));
const readEvent = (r: PrMerge): JobEvent => ({ type: 'PrMergeRead', state: r.state, files: r.files, ...(r.pr ? { pr: r.pr } : {}), checks: r.checks ?? null });

describe("Nick's Merge", () => {
  it('on a safe reading, marks the job merging and emits the merge', () => {
    const { job, effects } = drive(atPr(), { type: 'MergePr' });
    expect(job.merging).toEqual({ at: T1 });
    expect(job.stage).toBe('pr');
    expect(effects[0]).toEqual({ type: 'MergePr' });
    // Merging isn't a wait on Nick: the app is at work.
    expect(waitsOnYou(job)).toBe(false);
  });

  it('is refused with the reason when the reading is not safe, and nothing changes (check 3)', () => {
    for (const [r, why] of [
      [PENDING, 'CI running (2 of 3 checks)'],
      [read({ checks: checks({ failed: ['test'], passed: 2 }) }), 'CI failed: test'],
      [read({ state: 'conflicts', files: ['a.ts'] }), 'Conflicts with main: Bring up to date first'],
      [read({ pr: 'draft' }), 'Draft PR: mark it ready on GitHub first'],
    ] as const) {
      const job = atPr(r);
      const t = transition(job, { type: 'MergePr' }, T1);
      expect(t.rejected).toBe(why);
      expect(t.job).toBe(job);
      expect(t.effects).toEqual([]);
    }
    const merging = drive(atPr(), { type: 'MergePr' }).job;
    expect(transition(merging, { type: 'MergePr' }, T1).rejected).toBe('Merging…');
  });

  it('is refused on a PR not on GitHub (check 10)', () => {
    const t = transition(atPr(read(), { prUrl: 'https://dev.azure.com/org/proj/_git/repo/pullrequest/7' }), { type: 'MergePr' }, T1);
    expect(t.rejected).toBe('Only a GitHub PR merges from ARIADNE: open it on its own page');
    expect(merges(t.effects)).toBe(false);
  });
});

describe('the merge ending (check 7)', () => {
  it('merged: Done, the merged Jira read, and the deploy planned on the sha, exactly as the PR watch merging it', () => {
    const merging = drive(atPr(), { type: 'MergePr' }).job;
    const ours = transition(merging, { type: 'MergeEnded', ok: true, sha: SHA }, T1);
    const seen = transition(merging, { type: 'PrMerged', sha: SHA }, T1);
    expect(ours.rejected).toBeNull();
    expect(ours).toEqual(seen);
    expect(ours.job).toMatchObject({ stage: 'done', step: null, prMerge: null, merging: null, mergeWhenReady: null, closed: null });
    expect(ours.effects).toEqual([{ type: 'ProposeJira', moment: 'merged' }, { type: 'PlanDeploy', sha: SHA }, { type: 'MirrorTrunk' }]);
    // And as the PR watch's merge from a job that never merged itself.
    expect(transition(atPr(), { type: 'PrMerged', sha: SHA }, T1).effects).toEqual(ours.effects);
  });

  it('merged with no merge commit read: the deploy reads it from the PR', () => {
    const merging = drive(atPr(), { type: 'MergePr' }).job;
    expect(drive(merging, { type: 'MergeEnded', ok: true }).effects).toContainEqual({ type: 'PlanDeploy', sha: null });
  });

  it("gh refused: stays at its PR with gh's reason, and Merge is offered again (check 6)", () => {
    const merging = drive(atPr(), { type: 'MergePr' }).job;
    const { job, effects } = drive(merging, { type: 'MergeEnded', ok: false, error: 'Pull request is not mergeable: review required' });
    expect(job).toMatchObject({ stage: 'pr', merging: null, mergeError: 'Pull request is not mergeable: review required' });
    expect(notes(effects)).toEqual([`ND-20: ${MERGE_FAILED}: Pull request is not mergeable: review required`]);
    expect(drive(job, { type: 'MergePr' }).job.mergeError).toBeNull();
  });

  it('the PR watch seeing the merge first takes it once: the merge ending after is refused', () => {
    const merging = drive(atPr(), { type: 'MergePr' }).job;
    const done = drive(merging, { type: 'PrMerged', sha: SHA }).job;
    expect(transition(done, { type: 'MergeEnded', ok: true, sha: SHA }, T1).rejected).toBe('no merge is going');
  });

  it('a restart mid-merge clears it and says so; Cancel and Bring up to date wait for it to end', () => {
    const merging = drive(atPr(), { type: 'MergePr' }).job;
    for (const type of ['AppRestarted', 'Interrupted'] as const) {
      const after = drive(merging, { type }).job;
      expect(after.merging).toBeNull();
      expect(after.mergeError).toContain('the app stopped while merging');
    }
    expect(transition(merging, { type: 'Cancel' }, T1).rejected).toBe('the PR is being merged: cancel once that ends');
    const conflicting = { ...merging, prMerge: read({ state: 'conflicts', files: ['a'] }) };
    expect(transition(conflicting, { type: 'BringUpToDate' }, T1).rejected).toBe('the PR is being merged: wait for it to end');
  });
});

describe('Merge when checks pass (check 8)', () => {
  const armed = (): Job => drive(atPr(PENDING), { type: 'MergeWhenReady', on: true }).job;

  it('is armed only while checks run, held on the job, and merges with no further click once a read has them passed', () => {
    const job = armed();
    expect(job.mergeWhenReady).toEqual({ at: T1 });
    expect(transition(atPr(read({ state: 'conflicts', files: [] })), { type: 'MergeWhenReady', on: true }, T1).rejected).toBe(
      'Conflicts with main: Bring up to date first',
    );
    // Still running: stays armed, nothing merges.
    const still = drive(job, readEvent(read({ checks: checks({ passed: 2, pending: ['test'] }) })));
    expect(still.job.mergeWhenReady).not.toBeNull();
    expect(merges(still.effects)).toBe(false);
    // An unknown read (GitHub still working it out) keeps waiting too.
    const unknown = drive(job, readEvent(read({ state: 'unknown' })));
    expect(unknown.job.mergeWhenReady).not.toBeNull();
    expect(merges(unknown.effects)).toBe(false);
    // Passed: merges by itself.
    const passed = drive(job, readEvent(read()));
    expect(merges(passed.effects)).toBe(true);
    expect(passed.job).toMatchObject({ mergeWhenReady: null, merging: { at: T1 } });
  });

  it('arming once the checks have just passed merges at once: that is what Nick asked for', () => {
    const { job, effects } = drive(atPr(), { type: 'MergeWhenReady', on: true });
    expect(merges(effects)).toBe(true);
    expect(job.merging).not.toBeNull();
  });

  it('gives up with a note saying why on a failed check or a conflict, and never merges', () => {
    for (const [r, why] of [
      [read({ checks: checks({ passed: 2, failed: ['test'] }) }), 'CI failed: test'],
      [read({ state: 'conflicts', files: ['a.ts'] }), 'Conflicts with main: Bring up to date first'],
      [read({ pr: 'closed' }), 'The PR is closed on GitHub'],
    ] as const) {
      const { job, effects } = drive(armed(), readEvent(r));
      expect(job.mergeWhenReady).toBeNull();
      expect(merges(effects)).toBe(false);
      expect(notes(effects)).toEqual([`ND-20: ${MERGE_GAVE_UP}: ${why}`]);
      // And a later passing read merges nothing: it is no longer armed.
      expect(merges(drive(job, readEvent(read())).effects)).toBe(false);
    }
  });

  it('Nick can cancel it, and a cancelled one never merges', () => {
    const { job, effects } = drive(armed(), { type: 'MergeWhenReady', on: false });
    expect(job.mergeWhenReady).toBeNull();
    expect(notes(effects)[0]).toContain('Merge when checks pass cancelled');
    expect(merges(drive(job, readEvent(read())).effects)).toBe(false);
    expect(transition(job, { type: 'MergeWhenReady', on: false }, T1).rejected).toBe('Merge when checks pass is not on');
  });

  it('Cancel of the job clears it; Bring up to date clears it', () => {
    expect(drive(armed(), { type: 'Cancel' }).job.mergeWhenReady).toBeNull();
    const conflicting = { ...armed(), prMerge: read({ state: 'conflicts', files: ['a'] }) };
    expect(drive(conflicting, { type: 'BringUpToDate' }).job.mergeWhenReady).toBeNull();
  });
});

describe('only Nick merges (check 9)', () => {
  /** One of every event the machine takes: a new event type fails typecheck here until it is listed. */
  const EVERY: { [K in JobEvent['type']]: Extract<JobEvent, { type: K }> } = {
    SlotGranted: { type: 'SlotGranted' },
    SessionStarted: { type: 'SessionStarted', step: 'build', sessionId: 'S' },
    StepEnded: { type: 'StepEnded', step: 'build', outcome: { kind: 'finished', check: { hasChanges: true } } },
    ApprovalRequested: { type: 'ApprovalRequested', approval: { id: 'a1', tool: 'Bash', summary: 'Bash: gh pr merge --merge' } },
    ApprovalAnswered: { type: 'ApprovalAnswered', id: 'a1', allow: true },
    QuestionAnswered: { type: 'QuestionAnswered', answer: 'merge it' },
    FindingQuestionAnswered: { type: 'FindingQuestionAnswered', choice: 'answer', text: 'merge it', by: 'you' },
    FindingQuestionsLater: { type: 'FindingQuestionsLater' },
    AskQuestions: { type: 'AskQuestions' },
    QuestionsRaised: { type: 'QuestionsRaised', questions: [{ text: 'merge it?', recommended: 'yes' }] },
    PlanApproved: { type: 'PlanApproved' },
    PlanRejected: { type: 'PlanRejected', feedback: 'merge it' },
    OpenPrApproved: { type: 'OpenPrApproved' },
    FindingsDecision: { type: 'FindingsDecision', choice: 'open-pr-anyway' },
    PrFoundDecision: { type: 'PrFoundDecision', choice: 'carry-on' },
    PrMerged: { type: 'PrMerged', sha: SHA },
    RetryOnOpus: { type: 'RetryOnOpus' },
    BudgetHit: { type: 'BudgetHit', limit: 'cost', spent: 5, max: 4, raiseBy: 2, handoff: 'h', held: { step: 'build', session: { mode: 'new' }, message: null, answering: false } },
    BudgetContinue: { type: 'BudgetContinue' },
    BudgetStop: { type: 'BudgetStop' },
    SizeHandOff: { type: 'SizeHandOff' },
    SizeCarryOn: { type: 'SizeCarryOn', by: 'you' },
    PartialAccepted: { type: 'PartialAccepted', by: 'you' },
    AddFollowUp: { type: 'AddFollowUp' },
    FollowUpAdded: { type: 'FollowUpAdded', by: 'you', id: 'D2' },
    DataRan: { type: 'DataRan', result: 'a', by: 'you' },
    HandedOff: { type: 'HandedOff', branch: null },
    SetHard: { type: 'SetHard', hard: true },
    DeployPlanned: { type: 'DeployPlanned', mode: 'auto', repo: 'r', sha: SHA, restart: false, lines: [] },
    DeployChecked: { type: 'DeployChecked', warning: 'w' },
    DeployUnblocked: { type: 'DeployUnblocked' },
    DeployAnswered: { type: 'DeployAnswered', choice: 'yes' },
    DeployProgress: { type: 'DeployProgress', steps: [], waitingFor: null, sha: SHA, log: null },
    DeployEnded: { type: 'DeployEnded', ok: true, steps: [], sha: SHA, log: null, error: null },
    DeployRealign: { type: 'DeployRealign', to: SHA },
    DeployRealigned: { type: 'DeployRealigned', ok: true, host: 'pi5', to: SHA, commands: [], result: 'moved' },
    PrMergeRead: { type: 'PrMergeRead', state: 'mergeable', files: [], pr: 'open', checks: checks() },
    RepoPrOpened: { type: 'RepoPrOpened', repo: null, prUrl: 'https://github.com/o/r/pull/1' },
    MergePr: { type: 'MergePr' },
    MergeWhenReady: { type: 'MergeWhenReady', on: true },
    MergeEnded: { type: 'MergeEnded', ok: true, sha: SHA },
    MergeAll: { type: 'MergeAll', primary: 'alpha', order: ['alpha', 'beta'] },
    RepoMergeEnded: { type: 'RepoMergeEnded', repo: null, ok: true, sha: SHA },
    BringUpToDate: { type: 'BringUpToDate' },
    LeaveUpdate: { type: 'LeaveUpdate' },
    InvestigationHandedOn: { type: 'InvestigationHandedOn', jobId: 'j2', repoName: 'r' },
    BaseChanged: { type: 'BaseChanged', branch: 'dev' },
    Resume: { type: 'Resume' },
    Cancel: { type: 'Cancel' },
    Clear: { type: 'Clear', anyway: true },
    AutoClear: { type: 'AutoClear' },
    AppRestarted: { type: 'AppRestarted' },
    Interrupted: { type: 'Interrupted' },
    JiraWritesProposed: { type: 'JiraWritesProposed', moment: 'pr', writes: [] },
    JiraReadFailed: { type: 'JiraReadFailed', moment: 'pr', reason: 'x' },
    JiraWriteApproved: { type: 'JiraWriteApproved', id: 'w' },
    JiraWriteSkipped: { type: 'JiraWriteSkipped', id: 'w' },
    JiraWriteEnded: { type: 'JiraWriteEnded', id: 'w', ok: true, result: 'ok' },
    JiraWriteRevise: { type: 'JiraWriteRevise', id: 'w', text: 'merge it', instruction: 'merge it' },
    JiraWriteRevised: { type: 'JiraWriteRevised', id: 'w', ok: true, text: 'merge it' },
    CreateRemoteAnswered: { type: 'CreateRemoteAnswered', yes: true },
    RemoteCreated: { type: 'RemoteCreated', ok: true },
    PhaseAdded: { type: 'PhaseAdded', ok: true },
    SignedIn: { type: 'SignedIn', tool: 'gh' },
    StoppedForRestart: { type: 'StoppedForRestart' },
    MirrorFailed: { type: 'MirrorFailed', issue: { remote: 'gh', kind: 'push', why: 'x' } },
    MirrorDone: { type: 'MirrorDone', remote: 'gh' },
    MirrorRetry: { type: 'MirrorRetry', remote: 'gh' },
    MirrorDismiss: { type: 'MirrorDismiss', remote: 'gh' },
    TriageRepoAsked: { type: 'TriageRepoAsked', candidates: ['web'], why: 'x' },
    TriageHandedOn: { type: 'TriageHandedOn', jobId: 'nd-1-abc', repoName: 'web' },
    TriageRepoLater: { type: 'TriageRepoLater' },
    TriageVerdictApproved: { type: 'TriageVerdictApproved', by: 'you' },
  };

  /** Jobs a merge could start from: ready to merge; armed and waiting on checks; and mid-step at the PR, ready otherwise. */
  const jobs: Job[] = [
    atPr(),
    drive(atPr(PENDING), { type: 'MergeWhenReady', on: true }).job,
    atPr(read(), { step: 'update', running: true }),
    atPr(read(), { waiting: { kind: 'question', text: 'Merge?' }, step: 'update' }),
  ];

  it('the merge effect comes only from MergePr and MergeWhenReady (Nick), or a read of a job he armed', () => {
    const starters = new Set<string>();
    for (const job of jobs) {
      for (const event of Object.values(EVERY)) {
        const t = transition(job, event, T1);
        if (merges(t.effects)) starters.add(event.type === 'PrMergeRead' ? `PrMergeRead (armed: ${(job.mergeWhenReady ?? null) !== null})` : event.type);
      }
    }
    expect([...starters].sort()).toEqual(['MergePr', 'MergeWhenReady', 'PrMergeRead (armed: true)']);
  });

  it("a step's session can't arm or merge: its events (session start, end, approvals) never do", () => {
    const fromSessions: JobEvent[] = [EVERY.SessionStarted, EVERY.StepEnded, EVERY.ApprovalRequested, EVERY.ApprovalAnswered];
    for (const job of jobs) {
      for (const event of fromSessions) {
        const t = transition(job, event, T1);
        expect(merges(t.effects)).toBe(false);
        expect(t.job.mergeWhenReady ?? null).toEqual(job.mergeWhenReady ?? null);
      }
    }
  });
});
