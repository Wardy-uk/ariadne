// The board and Waiting on you for a Partial job: a red card with the unmet items under Waiting on you, the label, the Partial count
// on the project line, and nothing at all for a job that delivered everything (or was saved before delivery accounting).

import { describe, expect, it } from 'vitest';
import { boardOf, waitItems, waitLabel } from '../../src/app/board.js';
import { type Delivery, parseDelivery } from '../../src/core/delivery.js';
import { type Job, createJob, waitsOnYou } from '../../src/core/job.js';

const AT = '2026-12-27T10:00:00.000Z';
const NOW = Date.parse('2026-12-27T11:00:00.000Z');
const PR = 'https://github.com/Wardy-uk/work-loop/pull/41';

const report = (md: string, changed: string[] | null = null): Delivery => {
  const r = parseDelivery(md, changed);
  if ('error' in r) throw new Error(r.error);
  return { ...r.ok, at: AT };
};
const ONE_OF_FIVE = report(['1. Part 1 | met | src/a.ts', '2. Part 2 | not met | not built', '3. Part 3 | partly met | half', '4. Part 4 | not met | not built', '5. Part 5 | not met | not built'].join('\n'), ['src/a.ts']);

const job = (over: Partial<Job> = {}): Job => ({
  ...createJob({ id: 'job-1', request: 'Build the five parts', kind: 'build', repoPath: 'C:/r/r1', baseBranch: 'main', project: { project: 'Home', plannedId: 'S3' } }, AT),
  stage: 'pr',
  prUrl: PR,
  delivery: ONE_OF_FIVE,
  ...over,
});

describe('a Partial job on the board', () => {
  it('waits on Nick with a partial item listing the unmet items, before and after its PR merges', () => {
    for (const stage of ['pr', 'done'] as const) {
      const j = job({ stage });
      expect(waitsOnYou(j)).toBe(true);
      const item = waitItems(j).find((i) => i.kind === 'partial');
      expect(item).toMatchObject({ kind: 'partial', merged: stage === 'done', followUp: true });
      if (item?.kind !== 'partial') throw new Error('no partial item');
      expect(item.unmet).toHaveLength(4);
      expect(item.unmet.join('\n')).toContain('Part 3: partly met, half');
      expect(item.unverified).toEqual([]);
      expect(waitLabel(item)).toBe(`Waiting on you: ${item.line}`);
      expect(item.line).toContain('4 of 5');
    }
  });

  it('is under Waiting on you and its card says so', () => {
    const view = boardOf([job({ stage: 'done' })], NOW);
    expect(view.waiting.map((w) => w.job.id)).toEqual(['job-1']);
    expect(view.waitingOnYou).toBe(1);
    const card = view.columns.flatMap((c) => c.cards)[0];
    expect(card?.partial?.line).toContain('4 of 5');
    expect(card?.partial?.title).toContain('Part 2: not met, not built');
  });

  it('a met item that names a file not in the diff is listed as unverified', () => {
    const d = report('1. Part 1 | met | src/missing.ts', ['src/a.ts']);
    const j = job({ delivery: { ...d, items: [...d.items, { text: 'Part 2', status: 'not-met', detail: 'not built', files: [], unverified: null }] } });
    const item = waitItems(j).find((i) => i.kind === 'partial');
    if (item?.kind !== 'partial') throw new Error('no partial item');
    expect(item.unverified).toHaveLength(1);
    expect(item.unverified[0]).toContain('Part 1');
  });

  it('a decision takes it off Waiting on you', () => {
    const decided = job({ stage: 'done', delivery: { ...ONE_OF_FIVE, decision: { kind: 'accepted', by: 'Nick', at: AT, prUrl: PR } } });
    expect(waitsOnYou(decided)).toBe(false);
    expect(waitItems(decided).some((i) => i.kind === 'partial')).toBe(false);
    expect(boardOf([decided], NOW).columns.flatMap((c) => c.cards)[0]?.partial).toBeUndefined();
  });

  it('a cancelled Partial job, and one in no project, behave as they should', () => {
    expect(waitsOnYou(job({ stage: 'done', closed: { reason: 'cancelled' } }))).toBe(false);
    const alone = waitItems(job({ project: null })).find((i) => i.kind === 'partial');
    expect(alone).toMatchObject({ followUp: false });
  });
});

describe('a job that delivered everything, or has no report', () => {
  it.each([
    ['fully met', report('1. All of it | met | src/a.ts', ['src/a.ts'])],
    ['saved before delivery accounting', undefined],
  ])('%s adds no item, no card line and no wait', (_n, delivery) => {
    const base = job({ stage: 'pr' });
    const j: Job = delivery === undefined ? (({ delivery: _d, ...rest }) => rest as Job)(base) : { ...base, delivery };
    expect(waitItems(j).some((i) => i.kind === 'partial')).toBe(false);
    expect(boardOf([j], NOW).columns.flatMap((c) => c.cards)[0]?.partial).toBeUndefined();
  });
});
