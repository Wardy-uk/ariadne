import { describe, expect, it } from 'vitest';
import { PAUSE_DEFAULT_MIN, PAUSE_MAX, PAUSE_MIN, PAUSE_NUDGE_BEFORE_MS, nudgeDelayMs, pauseCheck, pauseOf } from '../../src/core/pause.js';

describe('the permission-prompt pause', () => {
  it('is 30 minutes by default, from 5 to 120', () => {
    expect([PAUSE_DEFAULT_MIN, PAUSE_MIN, PAUSE_MAX, PAUSE_NUDGE_BEFORE_MS]).toEqual([30, 5, 120, 300_000]);
  });

  it('gives the default, with no note, for a missing or non-number value', () => {
    for (const raw of [undefined, null, 'x', '45', {}, [], Number.NaN, Number.POSITIVE_INFINITY, true]) {
      expect(pauseOf(raw), String(raw)).toEqual({ minutes: 30, note: null });
    }
  });

  it('keeps a value in range', () => {
    expect(pauseOf(45)).toEqual({ minutes: 45, note: null });
    expect(pauseOf(5).minutes).toBe(5);
    expect(pauseOf(120).minutes).toBe(120);
  });

  it('clamps a value out of range, with a note naming it and the range', () => {
    expect(pauseOf(3)).toEqual({ minutes: 5, note: 'settings.json said 3: using 5 (5 to 120)' });
    expect(pauseOf(500)).toEqual({ minutes: 120, note: 'settings.json said 500: using 120 (5 to 120)' });
    expect(pauseOf(-1).minutes).toBe(5);
    expect(pauseOf(0).minutes).toBe(5);
  });

  it('refuses what the screen must refuse, saying the range, and accepts the rest', () => {
    for (const n of [4, 121, 0, -1, 2.5, Number.NaN, '30', null, undefined]) {
      expect(pauseCheck(n), String(n)).toContain('5 to 120');
    }
    for (const n of [5, 30, 120]) expect(pauseCheck(n)).toBeNull();
  });

  it('nudges 5 minutes before the pause, at once for a pause of 5', () => {
    expect(nudgeDelayMs(30 * 60_000)).toBe(25 * 60_000);
    expect(nudgeDelayMs(120 * 60_000)).toBe(115 * 60_000);
    expect(nudgeDelayMs(5 * 60_000)).toBe(0);
  });
});
