// Whether the main process's event loop stalled, pure (no electron import, no timers: main.ts ticks it through
// AppLife.every and writes what it returns to the relaunch log). On 14 Dec 2026 the window showed only its dark
// background and the tray's Quit hung, with ctl connecting and never being answered: a blocked main process, which
// nothing recorded. A tick that comes much later than it was due means something held the loop for that long (a
// synchronous call, a long blocking read); the line says how long, so the log shows when it happened.
//
// It can only speak once the loop is free again, so a stall that never ends leaves no line; the last tick before it
// is the nearest sign. It looks at gaps between its own ticks, never at the clock, so a laptop sleeping through the
// interval is the one false alarm (the gap is the sleep): that too is a stretch in which nothing ran.

/** How often main.ts ticks the watch. */
export const STALL_CHECK_MS = 1000;
/** A tick later than this beyond its due time is a stall. */
export const STALL_THRESHOLD_MS = 3000;

export interface StallWatchOptions {
  /** Milliseconds now (Date.now). */
  now: () => number;
  /** How often tick() is meant to be called. STALL_CHECK_MS by default. */
  everyMs?: number;
  /** How late a tick may be before it is a stall. STALL_THRESHOLD_MS by default. */
  thresholdMs?: number;
}

export class StallWatch {
  private last: number;
  private readonly everyMs: number;
  private readonly thresholdMs: number;

  constructor(private readonly opts: StallWatchOptions) {
    this.last = opts.now();
    this.everyMs = opts.everyMs ?? STALL_CHECK_MS;
    this.thresholdMs = opts.thresholdMs ?? STALL_THRESHOLD_MS;
  }

  /** Call every `everyMs`. Returns the log line when this tick came more than the threshold late, else null. */
  tick(): string | null {
    const at = this.opts.now();
    const gap = at - this.last;
    this.last = at;
    const late = gap - this.everyMs;
    if (late <= this.thresholdMs) return null;
    return `${new Date(at).toISOString()}  main process stalled: its event loop was blocked for about ${(late / 1000).toFixed(1)} s (a tick due every ${this.everyMs} ms came ${gap} ms after the last)`;
  }
}
