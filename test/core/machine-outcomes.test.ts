import { describe, expect, it } from 'vitest';
import { cardState, nowLine, outcomeLine, overrideLines, planCardLines, waitItems, waitLabel } from '../../src/app/board.js';
import { type Job, createJob, isAnswered, isHandedOff, waitsOnYou } from '../../src/core/job.js';
import { type Effect, type JobEvent, type StepCheck, describeWait, transition } from '../../src/core/machine.js';
import { DEFAULT_LIMITS, type FileChange, measureDiff, measureList, parseFileList } from '../../src/core/size.js';

const T0 = '2026-12-14T09:00:00.000Z';
const T1 = '2026-12-14T09:05:00.000Z';

function newJob(overrides: Partial<Parameters<typeof createJob>[0]> = {}): Job {
  return createJob({ id: 'job-1', request: 'Read ND-123 and answer it', kind: 'ticket', ticketKey: 'ND-123', repoPath: 'C:/repo', baseBranch: 'main', ...overrides }, T0);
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

const finished = (step: string, check: StepCheck = {}): JobEvent => ({ type: 'StepEnded', step, outcome: { kind: 'finished', check } }) as JobEvent;
const started = (step: string, sessionId: string): JobEvent => ({ type: 'SessionStarted', step, sessionId }) as JobEvent;
const claimed: JobEvent = { type: 'JiraWritesProposed', moment: 'claim', writes: [] };
const types = (effects: Effect[]): string[] => effects.map((e) => e.type);

const limits = DEFAULT_LIMITS;
const change = (path: string, added = 1): FileChange => ({ path, added, deleted: 0 });
const sizeOf = (changes: FileChange[]): NonNullable<StepCheck['size']> => ({ measure: measureDiff(changes, limits), limits });
const files = (n: number, lines = 1): FileChange[] => Array.from({ length: n }, (_, i) => change(`src/f${i}.ts`, lines));

const brief: StepCheck = { briefExists: true, doneWhenExists: true, visibleChange: false, triage: { outcome: 'change', why: 'a one-line fix' } };
const understoodInvisible: JobEvent[] = [{ type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', brief)];
const built = (check: StepCheck = {}): JobEvent[] => [...understoodInvisible, started('build', 'B'), finished('build', { hasChanges: true, ...check })];

describe('an Answer: a non-code ticket ends in finding.md (checks 1 and 4)', () => {
  const answerEvents: JobEvent[] = [{ type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { finding: { summary: 'The ND ticket asks for a query: 42 members' } })];

  it('ends in Done as Answered, never closed and never "not a code job"', () => {
    const { job, effects } = drive(newJob(), ...answerEvents);
    expect(job.stage).toBe('done');
    expect(job.closed).toBeNull();
    expect(job.outcome).toMatchObject({ kind: 'answer', summary: 'The ND ticket asks for a query: 42 members' });
    expect(isAnswered(job)).toBe(true);
    expect(isHandedOff(job)).toBe(false);
    expect(job.running).toBe(false);
    expect(JSON.stringify(job)).not.toContain('not a code job');
    // Nothing is removed: the finding is the product.
    expect(types(effects)).not.toContain('CloseJob');
    expect(types(effects)).not.toContain('RemoveWorktrees');
    // A ticket job drafts its Jira writes: the finding as a card, never posted by itself.
    expect(effects).toContainEqual({ type: 'ProposeJira', moment: 'finding' });
    expect(job.jiraWrites.map((w) => w.id)).toContain('read-finding');
  });

  it('shows on the card as "Answered: <summary>", in its own words on the job screen', () => {
    const { job } = drive(newJob(), ...answerEvents);
    expect(nowLine(job)).toBe('Answered: The ND ticket asks for a query: 42 members');
    expect(cardState(job)).toBe('done');
    expect(outcomeLine(job)).toBe('Answered: The ND ticket asks for a query: 42 members');
  });

  it('a free-text job ends Answered and proposes no Jira write (check 4)', () => {
    const { job, effects } = drive(newJob({ kind: 'build', ticketKey: null, request: 'why is the report slow?' }), { type: 'SlotGranted' }, started('understand', 'A'), finished('understand', { finding: { summary: 'It is the nightly import' } }));
    expect(job.outcome?.kind).toBe('answer');
    expect(job.jiraWrites).toEqual([]);
    expect(types(effects)).not.toContain('ProposeJira');
  });

  it('stop.md still ends a job, as "understand stopped it", investigations included (check 6)', () => {
    const closed = drive(newJob(), { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { stopReason: 'wrong repo' })).job;
    expect(closed.closed).toEqual({ reason: 'understand stopped it: wrong repo' });
    expect(closed.outcome ?? null).toBeNull();
    const inv = drive(newJob({ kind: 'investigate', repoPath: '', baseBranch: '' }), { type: 'SlotGranted' }, started('understand', 'A'), finished('understand', { stopReason: 'not a ticket' })).job;
    expect(inv.closed).toEqual({ reason: 'understand stopped it: not a ticket' });
  });
});

describe('a Hand off from understand (check 5)', () => {
  const handoffEvents: JobEvent[] = [{ type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { handoff: { summary: 'A new billing module', limit: 'more than one repo' } })];

  it('ends handed off: Done, closed null, an outcome of kind handoff, and the HandOff effect, with nothing removed', () => {
    const { job, effects } = drive(newJob(), ...handoffEvents);
    expect(job.stage).toBe('done');
    expect(job.closed).toBeNull();
    expect(job.outcome).toEqual({ kind: 'handoff', at: T1, summary: 'A new billing module', limit: 'more than one repo', branch: null });
    expect(isHandedOff(job)).toBe(true);
    expect(types(effects)).toContain('HandOff');
    expect(types(effects)).not.toContain('CloseJob');
    expect(types(effects)).not.toContain('RemoveWorktrees');
  });

  it('the runner then records the branch it kept, and nothing else changes', () => {
    const { job } = drive(newJob(), ...handoffEvents, { type: 'HandedOff', branch: { name: 'work-loop/job-1', sha: 'abc1234def' } });
    expect(job.outcome).toMatchObject({ kind: 'handoff', branch: { name: 'work-loop/job-1', sha: 'abc1234def' } });
    expect(outcomeLine(job)).toContain('work-loop/job-1 at abc1234');
  });

  it('is its own card state, distinct from done (merged) and from ended (cancelled)', () => {
    const handed = drive(newJob(), ...handoffEvents).job;
    const merged = { ...handed, outcome: null };
    const cancelled = drive(newJob(), { type: 'Cancel' }).job;
    expect(cardState(handed)).toBe('handed-off');
    expect(cardState(merged)).toBe('done');
    expect(cardState(cancelled)).toBe('idle');
    expect(nowLine(handed)).toBe('Handed off: A new billing module');
    expect(nowLine(cancelled)).toBe('Ended');
  });

  it('HandedOff is refused on a job that was not handed off', () => {
    expect(transition(newJob(), { type: 'HandedOff', branch: null }, T1).rejected).not.toBeNull();
  });
});

describe('an investigation ends in found, finding or handoff (check 7)', () => {
  const inv = (check: StepCheck): Job => drive(newJob({ kind: 'investigate', repoPath: '', baseBranch: '' }), { type: 'SlotGranted' }, started('understand', 'A'), finished('understand', check)).job;

  it('found.md waits for the repo, as before', () => {
    expect(inv({ foundRepo: { repo: 'neuro', why: 'it is the hub' } }).waiting).toEqual({ kind: 'repo-found', repo: 'neuro', why: 'it is the hub' });
  });

  it('finding.md ends it Answered', () => {
    const job = inv({ finding: { summary: 'It is a licence question' } });
    expect(job.outcome?.kind).toBe('answer');
    expect(job.closed).toBeNull();
  });

  it('handoff.md ends it handed off', () => {
    const job = inv({ handoff: { summary: 'It spans three services', limit: 'more than one repo' } });
    expect(job.outcome?.kind).toBe('handoff');
  });

  it('ending with none of them stops, naming all of them', () => {
    const job = inv({});
    expect(job.stopped?.reason).toContain('finding.md');
    expect(job.stopped?.reason).toContain('handoff.md');
  });
});

describe('triage in brief.md (check 8)', () => {
  it('stores Outcome and Why on the job, for the plan card', () => {
    const { job } = drive(newJob(), ...understoodInvisible);
    expect(job.triage).toEqual({ outcome: 'change', why: 'a one-line fix' });
    expect(planCardLines(job)[0]).toBe('Outcome: small change. a one-line fix');
  });

  it('a brief that says answer or handoff without its file stops, not a bare end', () => {
    const answer = drive(newJob(), { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { ...brief, triage: { outcome: 'answer', why: 'x' } })).job;
    expect(answer.stopped?.reason).toContain('no finding.md');
    const handoff = drive(newJob(), { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { ...brief, triage: { outcome: 'handoff', why: 'x' } })).job;
    expect(handoff.stopped?.reason).toContain('no handoff.md');
  });

  it('a job saved before triage has none, and the plan card says nothing of it', () => {
    expect(planCardLines(newJob())).toEqual([]);
  });

  it('the plan card shows the outcome and the plan file count', () => {
    const list = parseFileList('## Files\n- src/a.ts (~40 lines)\n- src/b.ts (~20 lines)\n- src/c.ts\n') ?? [];
    const size = { measure: measureList(list, limits), limits };
    const { job } = drive(
      newJob(),
      { type: 'SlotGranted' },
      claimed,
      started('understand', 'A'),
      finished('understand', { ...brief, visibleChange: true }),
      started('plan', 'A'),
      finished('plan', { planExists: true, size }),
    );
    expect(job.waiting).toEqual({ kind: 'approve-plan' });
    expect(planCardLines(job)).toEqual(['Outcome: small change. a one-line fix', 'Plan touches 3 files (limit 5) · 60 lines estimated (limit 200)']);
  });
});

describe('the plan-time check (check 12)', () => {
  const overList = parseFileList('## Files\n' + Array.from({ length: 7 }, (_, i) => `- src/f${i}.ts`).join('\n')) ?? [];
  const over = { measure: measureList(overList, limits), limits };

  it('a plan over a limit raises the size card instead of the plan gate', () => {
    const { job } = drive(newJob(), { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { ...brief, visibleChange: true }), started('plan', 'A'), finished('plan', { planExists: true, size: over }));
    expect(job.waiting).toMatchObject({ kind: 'size-limit', after: 'plan', estimated: true });
    expect(waitsOnYou(job)).toBe(true);
    expect(waitItems(job)[0]?.kind).toBe('size-limit');
    expect(waitLabel(waitItems(job)[0]!)).toBe('Waiting on you: over the size limit');
    expect(describeWait(job.waiting!)).toContain('7 files (limit 5)');
  });

  it('with no plan step, the brief`s own file list is held to the limits before the build', () => {
    const { job, effects } = drive(newJob(), { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { ...brief, size: over }));
    expect(job.waiting).toMatchObject({ kind: 'size-limit', after: 'plan' });
    expect(types(effects)).not.toContain('RunStep');
  });

  it('Carry on at the plan gate goes on to approving the plan; with no plan step, to the build', () => {
    const planned = drive(newJob(), { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { ...brief, visibleChange: true }), started('plan', 'A'), finished('plan', { planExists: true, size: over })).job;
    expect(drive(planned, { type: 'SizeCarryOn', by: 'Nick' }).job.waiting).toEqual({ kind: 'approve-plan' });
    const briefed = drive(newJob(), { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { ...brief, size: over })).job;
    const carried = drive(briefed, { type: 'SizeCarryOn', by: 'Nick' });
    // The claim's Jira writes were drafted empty, so the build starts at once.
    expect(carried.effects.find((e) => e.type === 'RunStep')).toMatchObject({ step: 'build' });
  });

  it('a plan that re-runs after Carry on does not trip the same limit again', () => {
    const planned = drive(newJob(), { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { ...brief, visibleChange: true }), started('plan', 'A'), finished('plan', { planExists: true, size: over })).job;
    const carried = drive(planned, { type: 'SizeCarryOn', by: 'Nick' }).job;
    const again = drive(carried, { type: 'PlanRejected', feedback: 'rename x' }, finished('plan', { planExists: true, size: over })).job;
    expect(again.waiting).toEqual({ kind: 'approve-plan' });
  });
});

describe('the tripwire after build and after fix (checks 11 and 13)', () => {
  it('a diff past a limit stops the job before review, with the limit and the measure', () => {
    const { job, effects } = drive(newJob(), ...built({ size: sizeOf(files(9, 50)) }));
    expect(job.waiting).toMatchObject({ kind: 'size-limit', after: 'build' });
    const w = job.waiting;
    expect(w?.kind === 'size-limit' && w.breaches.map((b) => [b.limit, b.measure, b.max])).toEqual([
      ['files', 9, 5],
      ['lines', 450, 200],
    ]);
    expect(types(effects)).not.toContain('RunStep');
    expect(job.stage).toBe('building');
    expect(job.reviewPasses).toBe(0);
    expect(waitsOnYou(job)).toBe(true);
  });

  it('a diff within the limits goes straight to review', () => {
    const { effects } = drive(newJob(), ...built({ size: sizeOf(files(5, 40)) }));
    expect(effects.find((e) => e.type === 'RunStep')).toMatchObject({ step: 'review' });
  });

  it('Carry on anyway records who, when and the breaches, and goes on to review', () => {
    const tripped = drive(newJob(), ...built({ size: sizeOf(files(9, 50)) })).job;
    const { job, effects } = drive(tripped, { type: 'SizeCarryOn', by: 'A. Pilot' });
    expect(effects.find((e) => e.type === 'RunStep')).toMatchObject({ step: 'review' });
    expect(job.waiting).toBeNull();
    expect(job.reviewPasses).toBe(1);
    expect(job.sizeOverrides).toHaveLength(1);
    expect(job.sizeOverrides?.[0]).toMatchObject({ by: 'A. Pilot', at: T1, after: 'build' });
    expect(job.sizeOverrides?.[0]?.breaches.map((b) => b.limit)).toEqual(['files', 'lines']);
    expect(overrideLines(job)[0]).toMatch(/^Carried on past 9 files \(limit 5\); 450 changed lines \(limit 200\): A\. Pilot, \d+ Dec \d\d:\d\d$/);
  });

  it('an empty name is recorded as "you"', () => {
    const tripped = drive(newJob(), ...built({ size: sizeOf(files(9)) })).job;
    expect(drive(tripped, { type: 'SizeCarryOn', by: '  ' }).job.sizeOverrides?.[0]?.by).toBe('you');
  });

  it('a fix past a limit stops before the re-check; a lifted limit stays lifted, a different one trips again', () => {
    const tripped = drive(newJob(), ...built({ size: sizeOf(files(6)) })).job;
    const reviewed = drive(tripped, { type: 'SizeCarryOn', by: 'Nick' }, started('review', 'C'), finished('review', { findingsExists: true, openFindings: 2 }), started('fix', 'F')).job;
    // The fix keeps to 6 files: that limit was carried on past, so it goes on to the re-check.
    const same = drive(reviewed, finished('fix', { hasChanges: true, size: sizeOf(files(6)) }));
    expect(same.effects.find((e) => e.type === 'RunStep')).toMatchObject({ step: 'recheck' });
    // The fix adds a migration: a different limit, which trips.
    const worse = drive(reviewed, finished('fix', { hasChanges: true, size: sizeOf([...files(6), change('db/migrations/0001.sql')]) })).job;
    expect(worse.waiting).toMatchObject({ kind: 'size-limit', after: 'fix' });
    expect(worse.waiting?.kind === 'size-limit' && worse.waiting.breaches.map((b) => b.limit)).toEqual(['neverSmall']);
    // And Carry on there goes on to the re-check, recording a second override.
    const carried = drive(worse, { type: 'SizeCarryOn', by: 'Nick' });
    expect(carried.effects.find((e) => e.type === 'RunStep')).toMatchObject({ step: 'recheck' });
    expect(carried.job.sizeOverrides).toHaveLength(2);
  });

  it('a Hard job is held to the same limits', () => {
    const { job } = drive(newJob({ hard: true }), ...built({ size: sizeOf(files(7)) }));
    expect(job.hard).toBe(true);
    expect(job.waiting).toMatchObject({ kind: 'size-limit', after: 'build' });
  });

  it('Hand off ends the job as handed off, committing the branch (the HandOff effect), and removes nothing', () => {
    const tripped = drive(newJob(), ...built({ size: sizeOf(files(9, 50)) })).job;
    const { job, effects } = drive(tripped, { type: 'SizeHandOff' });
    expect(job.stage).toBe('done');
    expect(job.closed).toBeNull();
    expect(job.waiting).toBeNull();
    expect(job.outcome).toMatchObject({ kind: 'handoff', limit: '9 files (limit 5); 450 changed lines (limit 200)' });
    expect(job.outcome?.summary).toContain('Over the size limit after build');
    expect(types(effects)).toContain('HandOff');
    expect(types(effects)).not.toContain('RemoveWorktrees');
    expect(types(effects)).not.toContain('RunStep');
  });

  it('the size answers are refused when no size card is waiting', () => {
    expect(transition(newJob(), { type: 'SizeHandOff' }, T1).rejected).not.toBeNull();
    expect(transition(newJob(), { type: 'SizeCarryOn', by: 'x' }, T1).rejected).not.toBeNull();
  });
});

describe('old saved jobs (check 13)', () => {
  it('a job with none of the new fields loads, plans and builds as before', () => {
    const job = newJob();
    const old = { ...job } as Partial<Job>;
    delete old.outcome;
    delete old.triage;
    delete old.planSize;
    delete old.sizeOverrides;
    const { job: after } = drive(old as Job, { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { briefExists: true, doneWhenExists: true, visibleChange: false }), started('build', 'B'), finished('build', { hasChanges: true }));
    expect(after.step).toBe('review');
    expect(planCardLines(old as Job)).toEqual([]);
    expect(overrideLines(old as Job)).toEqual([]);
    expect(outcomeLine(old as Job)).toBeNull();
  });
});
