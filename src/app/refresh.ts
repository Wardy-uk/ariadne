// The header's Refresh, pure: one reread at a time, and the button never left stuck on a failed one.

/**
 * Wraps `run` so a call while one is still in flight does nothing. `setBusy(true)` at the start and `setBusy(false)`
 * once it ends, even if it rejects. A rejection is swallowed: the window keeps the state it had.
 */
export function singleFlight(run: () => Promise<void>, setBusy: (busy: boolean) => void): () => Promise<void> {
  let inFlight = false;
  return async () => {
    if (inFlight) return;
    inFlight = true;
    setBusy(true);
    try {
      await run();
    } catch {
      // The last state stays on screen; the next click tries again.
    } finally {
      inFlight = false;
      setBusy(false);
    }
  };
}
