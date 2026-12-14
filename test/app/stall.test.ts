// The main process's event-loop stall detector (14 Dec 2026: a blank window and a Quit that was never answered, with
// nothing in any log to say the main process had been blocked).

import { describe, expect, it } from 'vitest';
import { STALL_CHECK_MS, STALL_THRESHOLD_MS, StallWatch } from '../../src/app/stall.js';

const START = Date.parse('2026-12-14T09:00:00.000Z');

function watch(over: { everyMs?: number; thresholdMs?: number } = {}) {
  let clock = START;
  const w = new StallWatch({ now: () => clock, ...over });
  /** The next tick comes `gap` ms after the last. */
  const after = (gap: number): string | null => {
    clock += gap;
    return w.tick();
  };
  return { after };
}

describe('StallWatch', () => {
  it('says nothing for ticks on time, or only a little late', () => {
    const { after } = watch();
    expect(after(STALL_CHECK_MS)).toBeNull();
    expect(after(STALL_CHECK_MS)).toBeNull();
    expect(after(STALL_CHECK_MS + 500)).toBeNull();
    expect(after(STALL_CHECK_MS + STALL_THRESHOLD_MS)).toBeNull(); // exactly the threshold late: not beyond it
  });

  it('for a tick more than the threshold late, gives one line with the stall length and the time', () => {
    const { after } = watch();
    expect(after(STALL_CHECK_MS)).toBeNull();
    const line = after(STALL_CHECK_MS + 7400);
    expect(line).toBe(
      `2026-12-14T09:00:09.400Z  main process stalled: its event loop was blocked for about 7.4 s (a tick due every 1000 ms came 8400 ms after the last)`,
    );
    expect(line).not.toContain('\n');
  });

  it('measures each tick from the one before, so a stall is reported once and the next on-time tick is quiet', () => {
    const { after } = watch();
    expect(after(STALL_CHECK_MS + 5000)).not.toBeNull();
    expect(after(STALL_CHECK_MS)).toBeNull();
    expect(after(STALL_CHECK_MS + 4000)).not.toBeNull();
  });

  it('counts a stall from when it was armed: a first tick that is very late is one', () => {
    const { after } = watch();
    expect(after(20_000)).toContain('blocked for about 19.0 s');
  });

  it('takes the interval and threshold it is given', () => {
    const { after } = watch({ everyMs: 100, thresholdMs: 250 });
    expect(after(100)).toBeNull();
    expect(after(350)).toBeNull();
    expect(after(351)).toContain('a tick due every 100 ms came 351 ms after the last');
  });

  it('the threshold is a few seconds, the check about a second', () => {
    expect(STALL_THRESHOLD_MS).toBeGreaterThanOrEqual(2000);
    expect(STALL_THRESHOLD_MS).toBeLessThanOrEqual(5000);
    expect(STALL_CHECK_MS).toBeLessThanOrEqual(2000);
  });
});
