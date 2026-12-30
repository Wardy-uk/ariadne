// The shape of a planned job's request (src/core/jobshape.ts): a request that names several parts or asks for more than the
// size rule allows gets a warning with an offer to split it; the escape-hatch wording with no follow-up is refused; a single
// part within the size rule is neither; and a job that went to review over the size rule says so in a line.

import { describe, expect, it } from 'vitest';
import { createJob } from '../../src/core/job.js';
import { escapeHatchRefusal, hasEscapeHatch, oversizeLine, partsOf, sizeAsk, splitWarning, STOP_FOR_SIZE_LINE } from '../../src/core/jobshape.js';
import { plannedRequest } from '../../src/core/project.js';

describe('a request naming several parts', () => {
  it('"Part 1", "Part 2" is two parts, and the warning offers one job per part, each depending on the one before', () => {
    const w = splitWarning('Part 1: the parser. Part 2: the screen. Part 3: the docs.');
    expect(partsOf('Part 1: a. Part 2: b.').count).toBe(2);
    expect(w).toMatch(/names 3 parts/);
    expect(w).toMatch(/likely outcome is a Partial delivery/);
    expect(w).toMatch(/split it into 3 jobs, one per part, each depending on the one before/);
    expect(w).toMatch(/"confirmed": true/);
  });

  it('numbered parts and several deliverables joined by "and" are flagged too', () => {
    expect(splitWarning('Build the following:\n1. the parser\n2. the board line')).toMatch(/2 numbered parts/);
    expect(splitWarning('Add the check, build the split offer and write the docs.')).toMatch(/3 separate deliverables/);
  });

  it('one part within the size rule has no warning, and "part of" is not a part', () => {
    expect(splitWarning('Add a warning to the Add a job check, as part of the plan tools.')).toBeNull();
    expect(splitWarning('Add the field and update its docs.')).toBeNull();
    expect(splitWarning('Part 1 of the work: the parser.')).toBeNull();
  });
});

describe('a request asking for more than the size rule allows', () => {
  it('names more files than the limit, or states a count past it', () => {
    const files = Array.from({ length: 13 }, (_, i) => `src/a${i}.ts`).join(', ');
    expect(sizeAsk(`Change ${files}`)).toMatch(/13 files \(the size rule allows 12\)/);
    expect(splitWarning(`Change ${files}`)).toMatch(/^Warning: it names 13 files/);
    expect(sizeAsk('Rewrite about 800 lines of the board')).toMatch(/800 lines \(the size rule allows 450\)/);
    expect(sizeAsk('Touch 12 files and 450 lines')).toBeNull();
  });
});

describe('the escape-hatch wording', () => {
  it('"stop at a clean part boundary" or "if it cannot fit, stop" is refused with no follow-up named', () => {
    for (const request of [
      'Build parts 1 to 5. If you cannot fit, stop at a clean part boundary and say so.',
      'Do the work. If it can\'t fit, stop.',
      'Stop at a clean boundary if the size rule bites.',
    ]) {
      expect(hasEscapeHatch(request)).toBe(true);
      expect(escapeHatchRefusal(request)).toMatch(/names no follow-up job for the remainder/);
      expect(escapeHatchRefusal(request)).toMatch(/Done-when report/);
    }
  });

  it('is allowed when the same request names where the remainder goes', () => {
    expect(escapeHatchRefusal('If it cannot fit, stop at a clean part boundary; the remainder goes to a follow-up job.')).toBeNull();
    expect(escapeHatchRefusal('Stop at a clean part boundary. The rest becomes job D9.')).toBeNull();
  });

  it('is not raised for ordinary wording', () => {
    expect(escapeHatchRefusal('Stop the old timer when the job ends.')).toBeNull();
    expect(escapeHatchRefusal('If it does not fit the column, wrap the text.')).toBeNull();
  });

  it('a planned request that allows stopping is told to end with the Done-when report; any other is unchanged', () => {
    const plain = plannedRequest({ request: 'Do the thing', doneWhen: 'it is done' });
    expect(plain).toBe('Do the thing\n\nDone when: it is done');
    const hatch = plannedRequest({ request: 'Do it; if it cannot fit, stop. The remainder goes to a follow-up job.', doneWhen: 'x' });
    expect(hatch).toContain(STOP_FOR_SIZE_LINE);
    expect(hatch.endsWith('\n\nDone when: x')).toBe(true);
  });
});

describe('the over-size note', () => {
  const job = (sizeOverrides: unknown[] | undefined) => ({ ...createJob({ id: 'job-x', kind: 'build', request: 'x', repoPath: 'C:/r/r1', baseBranch: 'main' }, '2026-12-27T10:00:00.000Z'), sizeOverrides: sizeOverrides as never });
  const breach = { limit: 'files', measure: 14, max: 12, paths: [] };

  it('says what the job reached review at, when it was carried on past a limit after build or fix', () => {
    const at = '2026-12-27T10:00:00.000Z';
    expect(oversizeLine(job([{ at, by: 'you', after: 'build', breaches: [breach] }]))).toBe('Over the size rule at review: 14 files (limit 12)');
    const later = { limit: 'lines', measure: 500, max: 450, paths: [] };
    expect(oversizeLine(job([{ at, by: 'you', after: 'build', breaches: [breach] }, { at, by: 'you', after: 'fix', breaches: [later] }]))).toBe('Over the size rule at review: 500 changed lines (limit 450)');
  });

  it('is null for a job that never went over, or was carried on only at understand or plan', () => {
    const at = '2026-12-27T10:00:00.000Z';
    expect(oversizeLine(job(undefined))).toBeNull();
    expect(oversizeLine(job([{ at, by: 'you', after: 'plan', breaches: [breach] }]))).toBeNull();
    expect(oversizeLine(job([{ at, by: 'you', after: 'understand', breaches: [], reason: { limit: 'big', summary: 's' } }]))).toBeNull();
  });
});
