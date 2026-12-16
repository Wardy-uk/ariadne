// How long a step waits on a permission prompt before it is paused as a question: Options' "Pause a step after a
// permission prompt waits". Pure. A waiting step holds a slot and a running claude, so it can't wait all day: 5 to 120
// minutes. The setting lives in <data>/settings.json (src/runner/settings.ts).

export const PAUSE_DEFAULT_MIN = 30;
export const PAUSE_MIN = 5;
export const PAUSE_MAX = 120;
/** The nudge goes this long before the pause. */
export const PAUSE_NUDGE_BEFORE_MS = 5 * 60_000;
/** The setting's name, as Options shows it. */
export const PAUSE_SETTING = 'Pause a step after a permission prompt waits';
export const PAUSE_RANGE_ERROR = `Use a whole number of minutes from ${PAUSE_MIN} to ${PAUSE_MAX}`;
/** The nudge's words, after the job's title. main.ts spots a notification by it. */
export const PAUSE_NUDGE_TEXT = 'a permission prompt pauses in 5 min';

/** Null when `n` is a whole number of minutes in range, else why not (what the screen says). */
export function pauseCheck(n: unknown): string | null {
  return typeof n === 'number' && Number.isInteger(n) && n >= PAUSE_MIN && n <= PAUSE_MAX ? null : PAUSE_RANGE_ERROR;
}

/** The minutes from a settings value: missing or not a number is the default; out of range is clamped, with a note. */
export function pauseOf(raw: unknown): { minutes: number; note: string | null } {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return { minutes: PAUSE_DEFAULT_MIN, note: null };
  const whole = Math.round(raw);
  const minutes = Math.min(PAUSE_MAX, Math.max(PAUSE_MIN, whole));
  return { minutes, note: minutes === raw ? null : `settings.json said ${raw}: using ${minutes} (${PAUSE_MIN} to ${PAUSE_MAX})` };
}

/** When the nudge fires, counted from the card being shown: the timeout less 5 minutes, at once for 5 or under. */
export function nudgeDelayMs(timeoutMs: number): number {
  return Math.max(0, timeoutMs - PAUSE_NUDGE_BEFORE_MS);
}
