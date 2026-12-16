import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MODEL_DEFAULTS } from '../../src/core/models.js';
import { dollars, optionsRowsOf, settingsOfRows, todayCostOf, todayLine } from '../../src/app/options.js';

describe('the Options screen (check 6)', () => {
  it('lists one row per step, with its model and effort, showing the defaults when nothing is saved', () => {
    const rows = optionsRowsOf(null);
    expect(rows.map((r) => [r.name, r.model, r.effort])).toEqual([
      ['Understand', 'sonnet', 'medium'],
      ['Plan', 'opus', 'high'],
      ['Build', 'sonnet', 'high'],
      ['Independent review', 'opus', 'high'],
      ['Fix', 'sonnet', 'high'],
      ['Review again', 'sonnet', 'medium'],
      ['Bring up to date', 'sonnet', 'medium'],
      ['Plan the phase', 'sonnet', 'medium'],
      ['Chat', 'sonnet', 'medium'],
    ]);
    expect(rows.every((r) => !r.changed)).toBe(true);
  });

  it('shows saved settings, marks a row that differs from the defaults, and sends rows back as settings', () => {
    const rows = optionsRowsOf({ ...MODEL_DEFAULTS, review: { model: 'sonnet', effort: 'low' } });
    expect(rows.find((r) => r.step === 'review')).toMatchObject({ model: 'sonnet', effort: 'low', changed: true });
    expect(settingsOfRows([{ step: 'review', model: ' sonnet ', effort: 'low' }])).toEqual({ review: { model: 'sonnet', effort: 'low' } });
  });

  it('is reached from the header, and saves through saveModels', () => {
    const main = readFileSync('src/app/renderer/main.tsx', 'utf8');
    expect(main).toContain("onClick={() => show('options')}");
    expect(main).toContain('<Options view={state.models}');
    expect(readFileSync('src/app/renderer/Options.tsx', 'utf8')).toContain('api.saveModels(settingsOfRows(rows))');
  });
});

describe("the header's total today (check 19)", () => {
  const midnight = '2026-12-13T00:00:00.000Z';

  it('sums the cost of runs ended since midnight, leaving out runs before it and runs with no cost', () => {
    const runs = [
      { id: 1, sessionId: 'a', endedAt: '2026-12-12T23:59:00.000Z', costUsd: 5 },
      { id: 2, sessionId: 'b', endedAt: '2026-12-13T09:00:00.000Z', costUsd: 1.25 },
      { id: 3, sessionId: 'c', endedAt: '2026-12-13T10:00:00.000Z', costUsd: null },
      { id: 4, sessionId: 'd', endedAt: '2026-12-13T11:00:00.000Z', costUsd: 2.5 },
      { id: 5, sessionId: 'e', endedAt: null, costUsd: 9 },
    ];
    expect(todayCostOf(runs, midnight)).toBe(3.75);
    expect(todayLine(todayCostOf(runs, midnight))).toBe('Today $3.75');
    expect(dollars(0)).toBe('$0.00');
  });

  it("counts a resumed run's own share: claude reports a resumed session's running total", () => {
    const runs = [
      // Built yesterday ($6), resumed today for fix: claude reports $8 for the session, $2 of it today's.
      { id: 1, sessionId: 'B', endedAt: '2026-12-12T22:00:00.000Z', costUsd: 6 },
      { id: 2, sessionId: 'B', endedAt: '2026-12-13T08:00:00.000Z', costUsd: 8 },
      { id: 3, sessionId: 'R', endedAt: '2026-12-13T09:00:00.000Z', costUsd: 1 },
    ];
    expect(todayCostOf(runs, midnight)).toBe(3);
  });

  it('is shown in the header', () => {
    expect(readFileSync('src/app/renderer/main.tsx', 'utf8')).toContain('{todayLine(state.todayCostUsd)}');
    expect(readFileSync('src/app/main.ts', 'utf8')).toContain('todayCostOf(jobs.flatMap((id) => store.runsFor(id)), midnight)');
  });
});
