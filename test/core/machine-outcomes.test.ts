import { describe, expect, it } from 'vitest';
import { cardState, nowLine, outcomeLine, overrideLines, planCardLines, waitItems, waitLabel } from '../../src/app/board.js';
import { type Job, createJob, isAnswered, isHandedOff, waitsOnYou } from '../../src/core/job.js';
import { type Effect, type JobEvent, type StepCheck, describeWait, transition } from '../../src/core/machine.js';
import { MODEL_DEFAULTS, modelFor } from '../../src/core/models.js';
import { DEFAULT_LIMITS, type FileChange, GROWTH_MARGIN, ceilingOf, measureDiff, measureList, parseFileList } from '../../src/core/size.js';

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

describe('a hand-off from understand is a question, not an end', () => {
  const handoffEvents: JobEvent[] = [{ type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { handoff: { summary: 'A new billing module', limit: 'more than one repo' } })];
  const reason = { summary: 'A new billing module', limit: 'more than one repo' };

  it('waits on Nick with the size card: not in Done, no outcome, no HandOff effect, nothing removed', () => {
    const { job, effects } = drive(newJob(), ...handoffEvents);
    expect(job.stage).not.toBe('done');
    expect(job.closed).toBeNull();
    expect(job.outcome ?? null).toBeNull();
    expect(isHandedOff(job)).toBe(false);
    expect(job.waiting).toEqual({ kind: 'size-limit', after: 'understand', breaches: [], reason });
    expect(waitsOnYou(job)).toBe(true);
    expect(types(effects)).not.toContain('HandOff');
    expect(types(effects)).not.toContain('CloseJob');
    expect(types(effects)).not.toContain('RemoveWorktrees');
    expect(describeWait(job.waiting!)).toContain('the agent judged it too big: more than one repo');
  });

  it('Hand off then ends it handed off: Done, closed null, the agent\'s summary and limit, and the HandOff effect', () => {
    const waiting = drive(newJob(), ...handoffEvents).job;
    const { job, effects } = drive(waiting, { type: 'SizeHandOff' });
    expect(job.stage).toBe('done');
    expect(job.closed).toBeNull();
    expect(job.waiting).toBeNull();
    expect(job.outcome).toEqual({ kind: 'handoff', at: T1, summary: 'A new billing module', limit: 'more than one repo', branch: null });
    expect(isHandedOff(job)).toBe(true);
    expect(types(effects)).toContain('HandOff');
    expect(types(effects)).not.toContain('CloseJob');
    expect(types(effects)).not.toContain('RemoveWorktrees');
  });

  it('the runner then records the branch it kept, and nothing else changes', () => {
    const { job } = drive(newJob(), ...handoffEvents, { type: 'SizeHandOff' }, { type: 'HandedOff', branch: { name: 'work-loop/job-1', sha: 'abc1234def' } });
    expect(job.outcome).toMatchObject({ kind: 'handoff', branch: { name: 'work-loop/job-1', sha: 'abc1234def' } });
    expect(outcomeLine(job)).toContain('work-loop/job-1 at abc1234');
  });

  it('is its own card state, distinct from done (merged) and from ended (cancelled)', () => {
    const handed = drive(newJob(), ...handoffEvents, { type: 'SizeHandOff' }).job;
    const merged = { ...handed, outcome: null };
    const cancelled = drive(newJob(), { type: 'Cancel' }).job;
    expect(cardState(handed)).toBe('handed-off');
    expect(cardState(merged)).toBe('done');
    expect(cardState(cancelled)).toBe('idle');
    expect(nowLine(handed)).toBe('Handed off: A new billing module');
    expect(nowLine(cancelled)).toBe('Ended');
  });

  it('Carry on records who and when (with the reason), runs understand again on its own session, and removes the agent\'s handoff.md', () => {
    const waiting = drive(newJob(), ...handoffEvents).job;
    const { job, effects } = drive(waiting, { type: 'SizeCarryOn', by: 'Nick' });
    expect(job.waiting).toBeNull();
    expect(job.stage).toBe('understanding');
    expect(job.running).toBe(true);
    expect(job.sizeOverrides).toEqual([{ at: T1, by: 'Nick', after: 'understand', breaches: [], reason }]);
    const run = effects.find((e) => e.type === 'RunStep');
    expect(run).toMatchObject({ step: 'understand', session: { mode: 'resume', sessionId: 'A' } });
    expect((run as { message: string }).message).toContain('carry on past your hand-off (more than one repo)');
    expect(types(effects)).toContain('DropHandoff');
    expect(types(effects).indexOf('DropHandoff')).toBeLessThan(types(effects).indexOf('RunStep'));
    expect(types(effects)).not.toContain('HandOff');
    expect(overrideLines(job)[0]).toMatch(/^Carried on past the agent judged it too big: more than one repo: Nick, \d+ Dec \d\d:\d\d$/);
  });

  it('Carry on changes no model, effort or Hard setting', () => {
    const waiting = drive(newJob(), ...handoffEvents).job;
    const { job } = drive(waiting, { type: 'SizeCarryOn', by: 'Nick' });
    expect(job.hard ?? false).toBe(false);
    expect(job.opusSteps ?? []).toEqual([]);
    for (const step of ['understand', 'plan', 'build', 'fix', 'review'] as const) {
      expect(modelFor(step, job, MODEL_DEFAULTS)).toEqual(modelFor(step, waiting, MODEL_DEFAULTS));
    }
  });

  it('a second hand-off after Carry on raises the card again, not an automatic end', () => {
    const carried = drive(newJob(), ...handoffEvents, { type: 'SizeCarryOn', by: 'Nick' }).job;
    const again = drive(carried, finished('understand', { handoff: { summary: 'Still too big', limit: 'a schema change' } }));
    expect(again.job.stage).not.toBe('done');
    expect(again.job.outcome ?? null).toBeNull();
    expect(again.job.waiting).toMatchObject({ kind: 'size-limit', after: 'understand', reason: { limit: 'a schema change' } });
    expect(types(again.effects)).not.toContain('HandOff');
  });

  it('Carry on then a brief goes on as a job always did', () => {
    const carried = drive(newJob(), ...handoffEvents, { type: 'SizeCarryOn', by: 'Nick' }, finished('understand', brief));
    expect(carried.effects.find((e) => e.type === 'RunStep')).toMatchObject({ step: 'build' });
  });
});

describe('only SizeHandOff ends a job handed off', () => {
  const planOver = { measure: measureList(parseFileList('## Files\n' + Array.from({ length: 7 }, (_, i) => `- src/f${i}.ts`).join('\n')) ?? [], limits), limits };
  const waits: Record<string, Job> = {
    understand: drive(newJob(), { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { handoff: { summary: 's', limit: 'l' } })).job,
    plan: drive(newJob(), { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { ...brief, visibleChange: true }), started('plan', 'A'), finished('plan', { planExists: true, size: planOver })).job,
    build: drive(newJob(), ...built({ size: sizeOf(files(9, 50)) })).job,
  };
  const events: JobEvent[] = [
    { type: 'SizeCarryOn', by: 'x' },
    { type: 'Resume' },
    { type: 'Cancel' },
    { type: 'SlotGranted' },
    { type: 'QuestionAnswered', answer: 'x' },
    { type: 'PlanApproved' },
    { type: 'PlanRejected', feedback: 'x' },
    { type: 'OpenPrApproved' },
    { type: 'SetHard', hard: true },
    finished('understand', { handoff: { summary: 's', limit: 'l' } }),
    finished('plan', { planExists: true, size: planOver }),
    finished('build', { hasChanges: true, size: sizeOf(files(9, 50)) }),
    finished('fix', { hasChanges: true, size: sizeOf(files(9, 50)) }),
  ];

  it('no event but SizeHandOff reaches an outcome of kind handoff, from any of the three waits', () => {
    for (const [at, job] of Object.entries(waits)) {
      expect(job.waiting?.kind, at).toBe('size-limit');
      for (const event of events) {
        const t = transition(job, event, T1);
        expect(t.job.outcome?.kind === 'handoff', `${event.type} at ${at}`).toBe(false);
        expect(types(t.effects), `${event.type} at ${at}`).not.toContain('HandOff');
      }
      const handed = transition(job, { type: 'SizeHandOff' }, T1);
      expect(handed.job.outcome?.kind).toBe('handoff');
      expect(types(handed.effects)).toContain('HandOff');
    }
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

  it('handoff.md raises the size card: it does not end, and Hand off then ends it handed off', () => {
    const job = inv({ handoff: { summary: 'It spans three services', limit: 'more than one repo' } });
    expect(job.stage).not.toBe('done');
    expect(job.outcome ?? null).toBeNull();
    expect(job.waiting).toMatchObject({ kind: 'size-limit', after: 'understand', reason: { summary: 'It spans three services', limit: 'more than one repo' } });
    const handed = transition(job, { type: 'SizeHandOff' }, T1);
    expect(handed.job.outcome).toMatchObject({ kind: 'handoff', summary: 'It spans three services', limit: 'more than one repo' });
  });

  it('Carry on runs the investigation\'s understand again on its session', () => {
    const job = drive(newJob({ kind: 'investigate', repoPath: '', baseBranch: '' }), { type: 'SlotGranted' }, started('understand', 'A'), finished('understand', { handoff: { summary: 's', limit: 'l' } }), { type: 'SizeCarryOn', by: 'Nick' });
    expect(job.effects.find((e) => e.type === 'RunStep')).toMatchObject({ step: 'understand', session: { mode: 'resume', sessionId: 'A' } });
    expect(types(job.effects)).toContain('DropHandoff');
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
    expect(waitLabel(waitItems(job)[0]!)).toBe('Waiting on you: too big for ARIADNE?');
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

  it('a project with no limit on files and lines raises no card for 9 files and 400 lines, after plan or build (check 9)', () => {
    const free = { ...DEFAULT_LIMITS, files: null, lines: null };
    const nine = Array.from({ length: 9 }, (_, i) => `- src/f${i}.ts (~45 lines)`).join('\n');
    const freeBuild = { measure: measureDiff(files(9, 45), free), limits: free };
    const freePlan = { measure: measureList(parseFileList(`## Files\n${nine}\n`) ?? [], free), limits: free };
    expect(drive(newJob(), ...built({ size: freeBuild })).effects.find((e) => e.type === 'RunStep')).toMatchObject({ step: 'review' });
    const planned = drive(newJob(), { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { ...brief, visibleChange: true }), started('plan', 'A'), finished('plan', { planExists: true, size: freePlan })).job;
    expect(planned.waiting).toEqual({ kind: 'approve-plan' });
    // The plan card says no limit; a job saved before (numbers only) still reads as it did.
    expect(planCardLines(planned).at(-1)).toBe('Plan touches 9 files (no limit) · 405 lines estimated (no limit)');
    // The same work held to the numbers still stops.
    expect(drive(newJob(), ...built({ size: sizeOf(files(9, 45)) })).job.waiting).toMatchObject({ kind: 'size-limit', after: 'build' });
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

describe('a fix after a carry-on may grow the diff to 1.5 times what the card showed, then asks again', () => {
  // A job the engineer carried on past at `seen`, then reviewed (one open finding) and now in its fix.
  const atFix = (seen: FileChange[]): Job => {
    const tripped = drive(newJob(), ...built({ size: sizeOf(seen) })).job;
    return drive(tripped, { type: 'SizeCarryOn', by: 'Nick' }, started('review', 'C'), finished('review', { findingsExists: true, openFindings: 1 }), started('fix', 'F')).job;
  };
  const fixEnds = (job: Job, changes: FileChange[]): Job => drive(job, finished('fix', { hasChanges: true, size: sizeOf(changes) })).job;
  const goesToRecheck = (job: Job): boolean => job.waiting === null && job.step === 'recheck';
  const askedFor = (job: Job): [string, number, number | null][] =>
    job.waiting?.kind === 'size-limit' ? job.waiting.breaches.map((b) => [b.limit, b.measure, b.max]) : [];

  it('the margin is 1.5, rounded up', () => {
    expect(GROWTH_MARGIN).toBe(1.5);
    expect(ceilingOf(7)).toBe(11);
    expect(ceilingOf(589)).toBe(884);
    expect(ceilingOf(10)).toBe(15);
  });

  it('files: carried on at 7, a fix finishing at 7 or 11 goes on to the re-check; 12 raises the card after fix', () => {
    const job = atFix(files(7));
    expect(goesToRecheck(fixEnds(job, files(7)))).toBe(true);
    expect(goesToRecheck(fixEnds(job, files(11)))).toBe(true);
    const asked = fixEnds(job, files(12));
    expect(asked.waiting).toMatchObject({ kind: 'size-limit', after: 'fix' });
    expect(askedFor(asked)).toEqual([['files', 12, 5]]);
    expect(waitsOnYou(asked)).toBe(true);
  });

  it('lines: carried on at 589, a fix ending at 883 or 884 goes on; 885 stops with the lines breach', () => {
    const job = atFix(files(1, 589));
    expect(goesToRecheck(fixEnds(job, files(1, 589)))).toBe(true);
    expect(goesToRecheck(fixEnds(job, files(1, 883)))).toBe(true);
    expect(goesToRecheck(fixEnds(job, files(1, 884)))).toBe(true);
    const asked = fixEnds(job, files(1, 885));
    expect(asked.waiting).toMatchObject({ kind: 'size-limit', after: 'fix' });
    expect(askedFor(asked)).toEqual([['lines', 885, 200]]);
  });

  it('carrying on at that second card raises the ceiling from the new figure', () => {
    const asked = fixEnds(atFix(files(7)), files(12));
    const carried = drive(asked, { type: 'SizeCarryOn', by: 'Nick' });
    expect(carried.effects.find((e) => e.type === 'RunStep')).toMatchObject({ step: 'recheck' });
    expect(carried.job.sizeOverrides).toHaveLength(2);
    // A later fix, after a second review: 18 is 12 x 1.5, so it goes on; 19 asks again.
    const again = (changes: FileChange[]): Job =>
      fixEnds(
        drive(carried.job, started('recheck', 'R'), finished('recheck', { findingsExists: true, openFindings: 1 }), { type: 'FindingsDecision', choice: 'fix-again' }, started('fix', 'G')).job,
        changes,
      );
    expect(goesToRecheck(again(files(18)))).toBe(true);
    expect(askedFor(again(files(19)))).toEqual([['files', 19, 5]]);
  });

  it('a job that never carried on still stops at the limit after a fix', () => {
    const reviewed = drive(newJob(), ...built({ size: sizeOf(files(5)) }), started('review', 'C'), finished('review', { findingsExists: true, openFindings: 1 }), started('fix', 'F')).job;
    expect(goesToRecheck(fixEnds(reviewed, files(5)))).toBe(true);
    const asked = fixEnds(reviewed, files(6));
    expect(asked.waiting).toMatchObject({ kind: 'size-limit', after: 'fix' });
    expect(askedFor(asked)).toEqual([['files', 6, 5]]);
  });

  it('a limit kind not carried on past still trips as before, even inside the margin', () => {
    const job = atFix(files(7));
    const asked = fixEnds(job, [...files(7), change('db/migrations/0001.sql')]);
    expect(askedFor(asked).map(([limit]) => limit)).toEqual(['neverSmall']);
    // Lines were never carried on past, so they trip at the plain limit: 7 files, 250 lines.
    expect(askedFor(fixEnds(job, files(7, 36))).map(([limit]) => limit)).toEqual(['lines']);
  });

  it('a limit carried on past for files does not lift lines, and the other way round', () => {
    expect(askedFor(fixEnds(atFix(files(1, 589)), files(7))).map(([limit]) => limit)).toEqual(['files']);
  });

  it("a margin never lifts a plan's or build's check: a re-run build is not stopped by it", () => {
    // Carried on past 7 files; the build is run again and measures 20, which the post-build check lets through as before.
    const building = drive(newJob(), ...understoodInvisible, started('build', 'B')).job;
    const carried: Job = {
      ...building,
      sizeOverrides: [{ at: T1, by: 'Nick', after: 'build', breaches: [{ limit: 'files', measure: 7, max: 5, paths: [] }] }],
    };
    const { job, effects } = drive(carried, finished('build', { hasChanges: true, size: sizeOf(files(20)) }));
    expect(job.waiting).toBeNull();
    expect(effects.find((e) => e.type === 'RunStep')).toMatchObject({ step: 'review' });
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

describe('a wrong-repo stop is a question on a ticket job, not an end', () => {
  const hub = { repo: 'hub', why: 'the member page lives there' };
  const web = { repo: 'web', why: 'the API call is there' };
  const stopped = (repos: { repo: string; why: string }[], overrides: Parameters<typeof newJob>[0] = {}): Job =>
    drive(newJob(overrides), { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { stopReason: 'belongs elsewhere', stopRepos: repos })).job;
  const handOn = (jobId: string, repoName: string, repo?: string): JobEvent => ({ type: 'InvestigationHandedOn', jobId, repoName, ...(repo ? { repo } : {}) });

  it('raises the repo-found card with the first repo and its why, and waits on Nick with nothing closed or started', () => {
    const { job, effects } = drive(newJob(), { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { stopReason: 'belongs elsewhere', stopRepos: [hub] }));
    expect(job.waiting).toEqual({ kind: 'repo-found', repo: 'hub', why: 'the member page lives there', repos: [hub], finding: 'belongs elsewhere', forget: null, started: [] });
    expect(waitsOnYou(job)).toBe(true);
    expect(job.closed).toBeNull();
    expect(types(effects)).not.toContain('CloseJob');
    expect(types(effects)).not.toContain('RemoveWorktrees');
    expect(types(effects)).not.toContain('AddJob');
    expect(waitItems(job)[0]).toMatchObject({ kind: 'repo-found', repo: 'hub' });
  });

  it('a stop with no repo named closes as before, and an investigation or a job with no ticket is unchanged', () => {
    expect(stopped([]).closed).toEqual({ reason: 'understand stopped it: belongs elsewhere' });
    expect(stopped([hub], { ticketKey: null, kind: 'build' }).closed).toEqual({ reason: 'understand stopped it: belongs elsewhere' });
    const inv = drive(newJob({ kind: 'investigate', repoPath: '', baseBranch: '' }), { type: 'SlotGranted' }, started('understand', 'A'), finished('understand', { stopReason: 'x', stopRepos: [hub] })).job;
    expect(inv.closed).toEqual({ reason: 'understand stopped it: x' });
  });

  it('carries the Remember mapping the job started with in `forget`, and nothing when it had none', () => {
    const remembered = { product: 'Members Hub', repoPath: 'C:/r/ndc' };
    expect(stopped([hub], { remembered }).waiting).toMatchObject({ kind: 'repo-found', forget: remembered });
    expect(stopped([hub]).waiting).toMatchObject({ kind: 'repo-found', forget: null });
    expect(newJob({ remembered }).remembered).toEqual(remembered);
    expect(newJob().remembered ?? null).toBeNull();
  });

  it('one repo: Start there closes the first job at once with a pointer naming the new job', () => {
    const t = drive(stopped([hub]), handOn('nd-123-abc', 'hub'));
    expect(t.job.closed?.reason).toBe("wrong repo: it's in hub; carried on as nd-123-abc");
    expect(types(t.effects)).toContain('CloseJob');
  });

  it('several repos: each Start there is recorded and the card keeps waiting until every repo has a job', () => {
    const two = stopped([hub, web]);
    expect(describeWait(two.waiting as never)).toContain('hub and web');
    const first = drive(two, handOn('nd-123-b', 'web', 'web'));
    expect(first.job.closed).toBeNull();
    expect(first.job.waiting).toMatchObject({ kind: 'repo-found', started: [{ repo: 'web', jobId: 'nd-123-b' }] });
    expect(waitsOnYou(first.job)).toBe(true);
    const second = drive(first.job, handOn('nd-123-a', 'hub', 'hub'));
    expect(second.job.closed?.reason).toBe('wrong repo: carried on as nd-123-a (hub), nd-123-b (web)');
  });

  it('refuses a repo already started, or one the stop never named, and Close at any point closes with nothing started', () => {
    const two = stopped([hub, web]);
    const first = drive(two, handOn('nd-123-a', 'hub', 'hub')).job;
    expect(transition(first, handOn('x', 'hub', 'hub'), T1).rejected).toContain('already started in hub');
    expect(transition(first, handOn('x', 'api', 'api'), T1).rejected).toContain("isn't one of the repos");
    expect(transition(first, handOn('x', 'api'), T1).rejected).toContain("isn't one of the repos");
    const closed = drive(two, { type: 'Cancel' }).job;
    expect(closed.stage).toBe('done');
  });
});

describe("a bypass project's job never raises the size card (bypassHandoff)", () => {
  const bypassJob = (overrides: Partial<Parameters<typeof createJob>[0]> = {}): Job =>
    newJob({ sizeBypass: true, project: { project: 'Big Bang', plannedId: 'D1' }, ...overrides });
  const overList = parseFileList('## Files\n' + Array.from({ length: 7 }, (_, i) => `- src/f${i}.ts`).join('\n')) ?? [];
  const over = { measure: measureList(overList, limits), limits };
  const handoff = { summary: 'A new billing module', limit: 'more than one repo' };
  const handoffEvents = (job: Job): { job: Job; effects: Effect[] } =>
    drive(job, { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { handoff }));

  it('a plan over the limit goes on to the plan gate, recording the breaches against the project', () => {
    const { job } = drive(bypassJob(), { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { ...brief, visibleChange: true }), started('plan', 'A'), finished('plan', { planExists: true, size: over }));
    expect(job.waiting).toEqual({ kind: 'approve-plan' });
    expect(job.sizeOverrides).toHaveLength(1);
    expect(job.sizeOverrides?.[0]).toMatchObject({ by: 'project Big Bang', at: T1, after: 'plan' });
    expect(job.sizeOverrides?.[0]?.breaches.map((b) => b.limit)).toEqual(['files']);
  });

  it('with no plan step, a brief over the limit goes on to the build', () => {
    const { job, effects } = drive(bypassJob(), { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { ...brief, size: over }));
    expect(job.waiting).toBeNull();
    expect(effects.find((e) => e.type === 'RunStep')).toMatchObject({ step: 'build' });
    expect(job.sizeOverrides?.[0]?.after).toBe('plan');
  });

  it('a build over the limit goes on to review, and the override is recorded', () => {
    const { job, effects } = drive(bypassJob(), ...built({ size: sizeOf(files(9, 50)) }));
    expect(job.waiting).toBeNull();
    expect(job.reviewPasses).toBe(1);
    expect(effects.find((e) => e.type === 'RunStep')).toMatchObject({ step: 'review' });
    expect(job.sizeOverrides).toHaveLength(1);
    expect(job.sizeOverrides?.[0]).toMatchObject({ by: 'project Big Bang', after: 'build' });
    expect(job.sizeOverrides?.[0]?.breaches.map((b) => b.limit)).toEqual(['files', 'lines']);
  });

  it('a fix over the limit goes on to the re-check', () => {
    const reviewed = drive(bypassJob(), ...built({ size: sizeOf(files(3)) }), started('review', 'C'), finished('review', { findingsExists: true, openFindings: 2 }), started('fix', 'F')).job;
    const { job, effects } = drive(reviewed, finished('fix', { hasChanges: true, size: sizeOf(files(9, 50)) }));
    expect(job.waiting).toBeNull();
    expect(effects.find((e) => e.type === 'RunStep')).toMatchObject({ step: 'recheck' });
    expect(job.sizeOverrides?.[0]).toMatchObject({ after: 'fix' });
  });

  it("understand's hand-off runs understand again on its author session, told to carry on, and drops handoff.md", () => {
    const { job, effects } = handoffEvents(bypassJob());
    expect(job.waiting).toBeNull();
    expect(job.stage).toBe('understanding');
    expect(job.running).toBe(true);
    expect(job.sizeOverrides).toEqual([{ at: T1, by: 'project Big Bang', after: 'understand', breaches: [], reason: handoff }]);
    const run = effects.find((e) => e.type === 'RunStep');
    expect(run).toMatchObject({ step: 'understand', session: { mode: 'resume', sessionId: 'A' } });
    expect((run as { message: string }).message).toContain('carry on past your hand-off (more than one repo)');
    expect(types(effects)).toContain('DropHandoff');
    expect(types(effects)).not.toContain('HandOff');
  });

  it('a second hand-off from the rerun raises the card as normal: no endless loop', () => {
    const carried = handoffEvents(bypassJob()).job;
    const again = drive(carried, finished('understand', { handoff: { summary: 'Still too big', limit: 'a schema change' } }));
    expect(again.job.waiting).toMatchObject({ kind: 'size-limit', after: 'understand', reason: { limit: 'a schema change' } });
    expect(again.job.sizeOverrides).toHaveLength(1);
    expect(types(again.effects)).not.toContain('RunStep');
  });

  it('a job without the flag still raises the card at each point, and Hand off and Carry on still work', () => {
    const plain = (): Job => newJob({ project: { project: 'Big Bang', plannedId: 'D1' } });
    expect(handoffEvents(plain()).job.waiting).toMatchObject({ kind: 'size-limit', after: 'understand' });
    const planned = drive(plain(), { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { ...brief, visibleChange: true }), started('plan', 'A'), finished('plan', { planExists: true, size: over })).job;
    expect(planned.waiting).toMatchObject({ kind: 'size-limit', after: 'plan' });
    expect(planned.sizeOverrides ?? []).toEqual([]);
    const tripped = drive(plain(), ...built({ size: sizeOf(files(9, 50)) })).job;
    expect(tripped.waiting).toMatchObject({ kind: 'size-limit', after: 'build' });
    expect(drive(tripped, { type: 'SizeCarryOn', by: 'Nick' }).effects.find((e) => e.type === 'RunStep')).toMatchObject({ step: 'review' });
    expect(drive(tripped, { type: 'SizeHandOff' }).job.outcome).toMatchObject({ kind: 'handoff' });
  });

  it('a job within the limits is unchanged, with no override recorded', () => {
    const { job, effects } = drive(bypassJob(), ...built({ size: sizeOf(files(5, 40)) }));
    expect(job.sizeOverrides ?? []).toEqual([]);
    expect(effects.find((e) => e.type === 'RunStep')).toMatchObject({ step: 'review' });
  });
});
