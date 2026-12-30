// Delivery accounting, pure: reading the builder's Done-when report, checking a met claim against the diff, what makes a job
// Partial, the follow-up's text, and the phrases `ctl not-built` looks for.

import { describe, expect, it } from 'vitest';
import {
  type DeliveryReport,
  followUpOf,
  isPartial,
  namedFiles,
  notBuiltIn,
  parseDelivery,
  partialLine,
  unmetOf,
  unverifiedOf,
} from '../../src/core/delivery.js';

const report = (md: string, changed: string[] | null = null): DeliveryReport => {
  const r = parseDelivery(md, changed);
  if ('error' in r) throw new Error(r.error);
  return r.ok;
};

/** A job with five parts that delivered the first and stopped at its boundary, as HB-S3 did. */
const ONE_OF_FIVE = [
  '1. Part 1: the sensor list | met | src/sensors.ts, test/sensors.test.ts',
  '2. Part 2: the alert rules | not met | stopped at the part boundary',
  '3. Part 3: the history chart | not met | not built',
  '4. Part 4: the export | not met | not built',
  '5. Part 5: the settings screen | not met | not built',
  'Stopped at: Part 2, as the brief allowed',
].join('\n');

describe('parseDelivery', () => {
  it('reads one line per item: its text, status and detail', () => {
    const d = report('1. Adds the box | met | src/box.ts\n2. Tests it | partly met | one case is missing\n3. Docs | not met | no time', null);
    expect(d.items.map((i) => [i.text, i.status, i.detail])).toEqual([
      ['Adds the box', 'met', 'src/box.ts'],
      ['Tests it', 'partly', 'one case is missing'],
      ['Docs', 'not-met', 'no time'],
    ]);
    expect(d.stoppedAt).toBeNull();
  });

  it('takes bullets and no numbers, any case, and a pipe inside the item text', () => {
    const d = report('- a | b is handled | MET | src/a.ts\n* Second | Partial | half of it');
    expect(d.items.map((i) => [i.text, i.status])).toEqual([
      ['a | b is handled', 'met'],
      ['Second', 'partly'],
    ]);
  });

  it('captures a "stopped at" or "not built" statement, and reads none, nothing and n/a as none', () => {
    expect(report('1. a | met | src/a.ts\nStopped at: part 2').stoppedAt).toBe('part 2');
    expect(report('1. a | met | src/a.ts\nNot built: the export').stoppedAt).toBe('the export');
    expect(report('1. a | met | src/a.ts\n**Stopped at:** none').stoppedAt).toBeNull();
    expect(report('1. a | met | src/a.ts\nStopped at: n/a').stoppedAt).toBeNull();
  });

  it('has no usable report without an item line, saying how to write one', () => {
    for (const md of ['', 'I did it all.', '## Done-when report\n\nStopped at: none']) {
      const r = parseDelivery(md, null);
      expect('error' in r && r.error).toContain('delivery.md has no Done-when line');
    }
  });
});

describe('a met claim is checked against the diff, never trusted blindly', () => {
  const changed = ['src/a.ts', 'test/a.test.ts'];

  it('is verified when every file it names is in the diff, however it is written', () => {
    const d = report('1. a | met | src/a.ts:12 and `test/a.test.ts`\n2. b | met | a.test.ts', changed);
    expect(d.items.map((i) => i.unverified)).toEqual([null, null]);
    expect(unverifiedOf(d)).toEqual([]);
  });

  it('is unverified when it names a file that is not in the diff', () => {
    const d = report('1. a | met | src/a.ts, src/missing.ts', changed);
    expect(d.items[0]?.unverified).toBe("it names src/missing.ts, not in the PR's diff");
    expect(unverifiedOf(d)).toEqual(["a: it names src/missing.ts, not in the PR's diff"]);
  });

  it('is unverified when it names no file or test at all', () => {
    expect(report('1. a | met | done', changed).items[0]?.unverified).toBe('it names no file or test that shows it');
  });

  it("checks nothing it can't: no diff, or an item that is not claimed met", () => {
    expect(report('1. a | met | src/nowhere.ts', null).items[0]?.unverified).toBeNull();
    expect(report('1. a | not met | src/nowhere.ts', changed).items[0]?.unverified).toBeNull();
  });

  it('never makes the job Partial by itself: unverified is shown, not decided', () => {
    expect(isPartial(report('1. a | met | src/missing.ts', changed))).toBe(false);
  });

  it('names only paths: words, numbers and urls are not files', () => {
    expect(namedFiles('see https://x.test/a.ts, version 1.5, src/a.ts:3-9, and e.g. ok.')).toEqual(['src/a.ts']);
  });
});

describe('Partial', () => {
  it('is any item short of met, or a stopped-at statement', () => {
    expect(isPartial(report('1. a | met | src/a.ts'))).toBe(false);
    expect(isPartial(report('1. a | met | src/a.ts\n2. b | partly met | most'))).toBe(true);
    expect(isPartial(report('1. a | not met | why'))).toBe(true);
    expect(isPartial(report('1. a | met | src/a.ts\nStopped at: part 2'))).toBe(true);
    expect(isPartial(null)).toBe(false);
  });

  it('a one-of-five-parts report lists the four unmet items and where it stopped', () => {
    const d = report(ONE_OF_FIVE, ['src/sensors.ts', 'test/sensors.test.ts']);
    expect(isPartial(d)).toBe(true);
    expect(partialLine(d)).toBe('Partial: 4 of 5 Done-when items are not met');
    expect(unmetOf(d)).toEqual([
      'Part 2: the alert rules: not met, stopped at the part boundary',
      'Part 3: the history chart: not met, not built',
      'Part 4: the export: not met, not built',
      'Part 5: the settings screen: not met, not built',
      'Stopped at: Part 2, as the brief allowed',
    ]);
  });
});

describe('the follow-up item', () => {
  const d = report(ONE_OF_FIVE);

  it('quotes every unmet item and the PR number, and says each is to be met', () => {
    const { request, doneWhen } = followUpOf({ plannedId: 'D3', jobId: 'job-9', prNumber: 41 }, d);
    expect(request).toContain('Follow-up to D3 (job job-9, PR #41)');
    for (const u of unmetOf(d)) expect(request).toContain(`- ${u}`);
    expect(doneWhen).toBe('Each of these is met: Part 2: the alert rules; Part 3: the history chart; Part 4: the export; Part 5: the settings screen.');
  });

  it('leaves the PR out when the job has none, and quotes a stop that left every item met', () => {
    expect(followUpOf({ plannedId: 'D3', jobId: 'job-9', prNumber: null }, d).request).toContain('(job job-9)');
    const stopped = followUpOf({ plannedId: 'D3', jobId: 'j', prNumber: 1 }, report('1. a | met | src/a.ts\nStopped at: the export'));
    expect(stopped.request).toContain('- Stopped at: the export');
    expect(stopped.doneWhen).toContain('the export');
  });
});

describe('what ctl not-built looks for', () => {
  it('finds each phrase in a PR description, whole words and any case', () => {
    expect(notBuiltIn('Part 1 of 5.\n\nStopped at the boundary. Part 2 is not built.')).toEqual(['not built', 'Stopped at', 'Part 2']);
    expect(notBuiltIn('NOT DONE: the export')).toEqual(['Not done']);
    expect(notBuiltIn('Fixes the parting of the ways. Notbuilt. Part 22.')).toEqual([]);
    expect(notBuiltIn('')).toEqual([]);
  });
});
