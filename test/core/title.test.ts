import { describe, expect, it } from 'vitest';
import { createJob } from '../../src/core/job.js';
import { TITLE_MAX, cutToLine, displaySummary, displayTitle, plannedTitle, shortTitle, ticketTitle } from '../../src/core/title.js';
import { Store } from '../../src/store/store.js';

const LONG_REQUEST =
  'Board cards show the whole request, so a long request turns a card into a wall of text. Give each job a short title ' +
  '(under 60 characters) and a one-line summary, written once when the job starts. For a ticket job, use the ticket key ' +
  "and the ticket's own summary. A card shows only: the title, the repo by its name, the step and how long it's been " +
  'running, and what it is waiting on if anything. The full request moves to the job screen.';

describe('a short title', () => {
  it('cuts a request of several hundred characters under 60, at a whole word, with … (check 1)', () => {
    expect(LONG_REQUEST.length).toBeGreaterThan(400);
    const title = shortTitle(LONG_REQUEST);
    expect(title.length).toBeLessThanOrEqual(TITLE_MAX);
    expect(title.length).toBeLessThan(60);
    expect(title.endsWith('…')).toBe(true);
    // Every word in it is whole: it is the request's start, ending where a word did.
    const words = title.slice(0, -1);
    expect(LONG_REQUEST.startsWith(words)).toBe(true);
    expect(LONG_REQUEST[words.length]).toMatch(/[\s,.]/);
  });

  it('keeps a short request whole, takes the first line, and collapses spaces', () => {
    expect(shortTitle('Fix the export')).toBe('Fix the export');
    expect(shortTitle('\n  Fix   the import\nMore detail')).toBe('Fix the import');
  });

  it('keeps the last whole word when the cut falls just before a space', () => {
    expect(cutToLine('aaaa bbbb cccc', 10)).toBe('aaaa bbbb…');
    expect(cutToLine('aaaa bbbbbb', 8)).toBe('aaaa…');
  });

  it('cuts one very long word where it must', () => {
    expect(shortTitle('x'.repeat(100))).toBe(`${'x'.repeat(TITLE_MAX - 1)}…`);
  });
});

describe("a ticket job's title", () => {
  it("is the key and the ticket's summary (checks 2 and 3)", () => {
    expect(ticketTitle('ND-615', 'Update admin Node version')).toBe('ND-615 · Update admin Node version');
  });

  it('is cut under 60 when the summary is long', () => {
    const title = ticketTitle('ND-1244', 'Members Hub export fails for branches with more than ten thousand contacts on the list');
    expect(title.length).toBeLessThan(60);
    expect(title).toMatch(/^ND-1244 · Members Hub export fails .*\w…$/);
  });

  it('is the key alone with no summary', () => {
    expect(ticketTitle('ND-615', null)).toBe('ND-615');
    expect(ticketTitle('ND-615', '  ')).toBe('ND-615');
  });
});

describe('a job stored before titles (check 4)', () => {
  it('still shows a title under 60 characters, from its request', () => {
    const store = new Store(':memory:');
    const { title: _t, summary: _s, ...old } = createJob({ id: 'j', request: LONG_REQUEST, kind: 'build', repoPath: '.', baseBranch: 'main' }, 'T0');
    store.saveJob(old as never);
    const job = store.getJob('j');
    expect(job?.title).toBeNull();
    expect(job?.summary).toBeNull();
    expect(job && displayTitle(job).length).toBeLessThan(60);
    expect(job && displaySummary(job)).toBeNull();
  });

  it("puts an old ticket job's key in front, unless its request starts with it", () => {
    expect(displayTitle({ request: 'Fix the export', ticketKey: 'ND-1' })).toBe('ND-1 · Fix the export');
    expect(displayTitle({ request: 'nd-1 fix the export', ticketKey: 'ND-1' })).toBe('nd-1 fix the export');
    expect(displayTitle({ request: LONG_REQUEST, ticketKey: 'ND-1' }).length).toBeLessThan(60);
  });

  it("uses the job's own title once it has one", () => {
    expect(displayTitle({ request: LONG_REQUEST, ticketKey: null, title: 'Short card titles' })).toBe('Short card titles');
  });
});

describe('a planned job that is a part of a ticket', () => {
  it('opens with "<KEY>, part n of m", then the request\'s first line, under 60', () => {
    const t = plannedTitle({ request: 'Export, UI side\n\nThe button', repo: 'r1', ticket: 'ND-123', part: { n: 1, of: 2 } });
    expect(t).toBe('ND-123, part 1 of 2 · Export, UI side');
    expect(plannedTitle({ request: `${'long words '.repeat(20)}`, repo: 'r1', ticket: 'ND-123', part: { n: 2, of: 2 } }).length).toBeLessThan(60);
  });

  it('is unchanged without a part, or for an Add a repo step', () => {
    expect(plannedTitle({ request: 'Export\n\nbody', repo: 'r1', ticket: 'ND-123' })).toBe('Export');
    expect(plannedTitle({ request: 'x', repo: 'r9', kind: 'add-repo', ticket: 'ND-1', part: { n: 1, of: 2 } })).toBe('Add r9');
  });
});
