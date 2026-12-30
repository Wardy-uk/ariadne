// The machine's side of delivery accounting: a build can't end without its Done-when report, a report short of met makes the job
// Partial (it waits on Nick, at the PR and once merged), Accept as complete and Add follow-up are Nick's one decision, and a
// job that delivered everything behaves exactly as before.

import { describe, expect, it } from 'vitest';
import { type DeliveryRead, deliveryMissing, parseDelivery } from '../../src/core/delivery.js';
import { type Job, createJob, waitsOnYou } from '../../src/core/job.js';
import { type Effect, type JobEvent, transition } from '../../src/core/machine.js';
import { waitItems } from '../../src/app/board.js';

const T0 = '2026-12-27T09:00:00.000Z';
const T1 = '2026-12-27T09:05:00.000Z';
const PR = 'https://github.com/Wardy-uk/work-loop/pull/41';

const newJob = (over: Partial<Parameters<typeof createJob>[0]> = {}): Job =>
  createJob({ id: 'job-1', request: 'Build the five parts', kind: 'build', ticketKey: null, repoPath: 'C:/repo', baseBranch: 'main', project: { project: 'Home', plannedId: 'D3' }, ...over }, T0);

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

const finished = (step: string, check: object = {}): JobEvent => ({ type: 'StepEnded', step, outcome: { kind: 'finished', check } }) as JobEvent;
const started = (step: string, sessionId: string): JobEvent => ({ type: 'SessionStarted', step, sessionId }) as JobEvent;

const read = (md: string, changed: string[] | null = null): DeliveryRead => parseDelivery(md, changed);
const FULL = read('1. The five parts | met | src/parts.ts, test/parts.test.ts', ['src/parts.ts', 'test/parts.test.ts']);
const ONE_OF_FIVE = read(
  [
    '1. Part 1 | met | src/parts.ts',
    '2. Part 2 | not met | stopped at the part boundary',
    '3. Part 3 | not met | not built',
    '4. Part 4 | not met | not built',
    '5. Part 5 | not met | not built',
    'Stopped at: Part 2',
  ].join('\n'),
  ['src/parts.ts'],
);

const toBuild = [{ type: 'SlotGranted' }, started('understand', 'A'), finished('understand', { briefExists: true, doneWhenExists: true, visibleChange: false }), started('build', 'B')] as JobEvent[];
const toReview = (delivery: DeliveryRead | null | undefined): JobEvent[] => [...toBuild, finished('build', { hasChanges: true, ...(delivery === undefined ? {} : { delivery }) })];
const reviewed = [started('review', 'C'), finished('review', { findingsExists: true, openFindings: 0 })] as JobEvent[];
const prOpened = [{ type: 'OpenPrApproved' }, finished('open-pr', { prUrl: PR })] as JobEvent[];
const atPr = (delivery: DeliveryRead | null): Job => drive(newJob(), ...toReview(delivery), ...reviewed, ...prOpened).job;
const merged = (delivery: DeliveryRead | null): Job => drive(atPr(delivery), { type: 'PrMerged', sha: 'a'.repeat(40) }).job;

describe('a build that ends without a Done-when report', () => {
  it('is held at build with that reason, and never goes to review', () => {
    const missing: DeliveryRead = { error: deliveryMissing('build') };
    const { job, effects } = drive(newJob(), ...toReview(missing));
    expect(job.stopped?.reason).toBe(deliveryMissing('build'));
    expect(job.stopped?.reason).toContain('delivery.md');
    expect(job.step).toBe('build');
    expect(effects.some((e) => e.type === 'RunStep' && e.step === 'review')).toBe(false);
    expect(waitsOnYou(job)).toBe(true);
    expect(job.delivery ?? null).toBeNull();
  });

  it('is held the same way for a report with no item line', () => {
    const empty = read('I did it all.');
    expect('error' in empty).toBe(true);
    expect(drive(newJob(), ...toReview(empty)).job.stopped?.reason).toContain('has no Done-when line');
  });

  it('a fix that wrote a bad report is held too, while one that wrote none leaves the earlier report', () => {
    const atFix = drive(newJob(), ...toReview(ONE_OF_FIVE), started('review', 'C'), finished('review', { findingsExists: true, openFindings: 1 }), started('fix', 'F'));
    expect(drive(atFix.job, finished('fix', { hasChanges: true, delivery: read('nothing') })).job.stopped).not.toBeNull();
    const kept = drive(atFix.job, finished('fix', { hasChanges: true }));
    expect(kept.job.stopped).toBeNull();
    expect(kept.job.delivery?.items).toHaveLength(5);
  });
});

describe('a job that delivered everything behaves exactly as before', () => {
  it('goes to review and the PR, waits on nothing, and merges to Done with no decision to make', () => {
    const building = drive(newJob(), ...toReview(FULL));
    expect(building.job.step).toBe('review');
    expect(building.job.delivery?.items.every((i) => i.status === 'met')).toBe(true);
    const pr = atPr(FULL);
    expect(pr.stage).toBe('pr');
    expect(waitsOnYou(pr)).toBe(false);
    expect(waitItems(pr).some((w) => w.kind === 'partial')).toBe(false);
    const done = merged(FULL);
    expect(done.stage).toBe('done');
    expect(waitsOnYou(done)).toBe(false);
  });

  it('a check with no delivery at all (every check made before delivery accounting) leaves the job without the key', () => {
    const job = drive(newJob(), ...toReview(undefined)).job;
    expect('delivery' in job).toBe(false);
    expect(job.step).toBe('review');
  });
});

describe('a Partial job', () => {
  it('goes through review as usual, then waits on Nick at its PR with the items listed (the card is red)', () => {
    const building = drive(newJob(), ...toReview(ONE_OF_FIVE));
    // Nothing waits while the app is at work: the review runs.
    expect(building.job.step).toBe('review');
    expect(waitsOnYou(building.job)).toBe(false);
    const pr = atPr(ONE_OF_FIVE);
    expect(waitsOnYou(pr)).toBe(true);
    const item = waitItems(pr).find((w) => w.kind === 'partial');
    expect(item).toMatchObject({ kind: 'partial', line: 'Partial: 4 of 5 Done-when items are not met', merged: false, followUp: true });
    expect(item && 'unmet' in item && item.unmet).toHaveLength(5);
  });

  it('may still be merged, and then lands as Partial: Done, waiting on Nick, with its record whole', () => {
    const done = merged(ONE_OF_FIVE);
    expect(done.stage).toBe('done');
    expect(done.closed).toBeNull();
    expect(waitsOnYou(done)).toBe(true);
    expect(waitItems(done).find((w) => w.kind === 'partial')).toMatchObject({ merged: true });
    expect(done.delivery?.decision ?? null).toBeNull();
  });

  it('is not Partial once cancelled: it ended', () => {
    const cancelled = drive(atPr(ONE_OF_FIVE), { type: 'Cancel' }).job;
    expect(waitsOnYou(cancelled)).toBe(false);
  });

  it("can't be cleared until Nick has decided, then can", () => {
    const done = merged(ONE_OF_FIVE);
    expect(transition(done, { type: 'Clear' }, T1).rejected).toContain('Partial');
    expect(transition(done, { type: 'AutoClear' }, '2027-01-30T00:00:00.000Z').rejected).toContain('Partial');
    const accepted = drive(done, { type: 'PartialAccepted', by: 'Nick' }).job;
    expect(transition(accepted, { type: 'Clear' }, T1).rejected).toBeNull();
  });
});

describe("Nick's decision on a Partial job", () => {
  it('Accept as complete records who, when and the PR, and stops it waiting', () => {
    const { job, effects } = drive(merged(ONE_OF_FIVE), { type: 'PartialAccepted', by: 'Nick' });
    expect(job.delivery?.decision).toEqual({ kind: 'accepted', by: 'Nick', at: T1, prUrl: PR });
    expect(waitsOnYou(job)).toBe(false);
    expect(waitItems(job)).toEqual([]);
    expect(effects.some((e) => e.type === 'Notify' && e.text.includes('accepted as complete by Nick'))).toBe(true);
    // The report itself is kept: the history still says what was left out.
    expect(job.delivery?.items.filter((i) => i.status !== 'met')).toHaveLength(4);
  });

  it('can be made at the open PR too, before it merges', () => {
    const job = drive(atPr(ONE_OF_FIVE), { type: 'PartialAccepted', by: 'Nick' }).job;
    expect(job.delivery?.decision?.kind).toBe('accepted');
    expect(waitsOnYou(job)).toBe(false);
  });

  it('FollowUpAdded records the planned item it made, once', () => {
    const job = drive(merged(ONE_OF_FIVE), { type: 'FollowUpAdded', by: 'Nick', id: 'D9' }).job;
    expect(job.delivery?.decision).toEqual({ kind: 'follow-up', by: 'Nick', at: T1, prUrl: PR, followUp: 'D9' });
    expect(waitsOnYou(job)).toBe(false);
    // A second press can't make a second decision, so the app never makes a second item.
    expect(transition(job, { type: 'FollowUpAdded', by: 'Nick', id: 'D10' }, T1).rejected).toContain('already made');
    expect(transition(job, { type: 'PartialAccepted', by: 'Nick' }, T1).rejected).toContain('already made');
    expect(job.delivery?.decision?.followUp).toBe('D9');
  });

  it('is refused for a job that is not Partial, and the press alone changes nothing', () => {
    for (const event of [{ type: 'PartialAccepted', by: 'Nick' }, { type: 'FollowUpAdded', by: 'Nick', id: 'D9' }] as JobEvent[]) {
      expect(transition(merged(FULL), event, T1).rejected).toContain('not Partial');
      expect(transition(merged(null), event, T1).rejected).toContain('not Partial');
    }
    const press = transition(merged(ONE_OF_FIVE), { type: 'AddFollowUp' }, T1);
    expect(press.rejected).not.toBeNull();
    expect(press.job).toEqual(merged(ONE_OF_FIVE));
  });

  it('is refused before the job reaches its PR', () => {
    const building = drive(newJob(), ...toReview(ONE_OF_FIVE)).job;
    expect(transition(building, { type: 'PartialAccepted', by: 'Nick' }, T1).rejected).toContain('not at its PR');
  });
});
