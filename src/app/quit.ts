// Quitting the desktop app, pure (no electron import: main.ts passes in the tray, the store, the log and the error
// box). On 13 Dec 2026 restart-self hung ARIADNE: quit() closed the store while Up next's interval and the tray's
// redraw timeout were still armed; they fired, read the closed store, threw "database is not open", and Electron's
// error box kept the old process alive, so the relauncher, waiting for it to exit, gave up.
//
// The rules: every timer the main process arms goes through here, so quit clears them all first; a timer or handler
// that fires anyway once quitting has begun does nothing; quit stops every part that can reach the store, destroys the
// tray, and only then closes the store; and an uncaught error while quitting is one line in the relaunch log, never a
// dialog, and quitting goes on.
//
// And quitting ends the process (13 and 14 Dec 2026: after ctl quit and after the tray's Quit the main process, with
// its GPU helper, stayed alive for over a minute and held the single-instance lock, so restart-self's relauncher gave
// up). app.quit() only asks: anything still holding the process (a handle, a child, a blocked call) keeps it. So once
// app.quit() has been called a grace timer is armed, and if the process is still here when it fires, app.exit() ends it.

/** The timer calls, injected so a test can see what is armed and cleared, and in what order. */
export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as NodeJS.Timeout),
};

/** What quit does after clearing the timers, in this order. */
export interface QuitSteps {
  /** Each part that can reach the store (Up next, the runner, Setup...), stopped in this order. */
  stops: { name: string; stop: () => void }[];
  /** Destroys the tray, and forgets it, so nothing updates a destroyed tray. */
  destroyTray: () => void;
  /** Last but one: nothing armed or stopped above can reach the store after this. */
  closeStore: () => void;
  /** Electron's app.quit(). */
  appQuit: () => void;
  /** Electron's app.exit(0): ends the process now, whatever still holds it. Called only if the process is still here after the grace period. */
  forceExit: () => void;
}

/** How long the process has to end by itself after app.quit() before it is ended for it. */
export const QUIT_GRACE_MS = 5000;

export interface AppLifeOptions {
  timers?: Timers;
  /** The grace period between app.quit() and the forced exit. QUIT_GRACE_MS by default. */
  graceMs?: number;
  /** Appends one line to <data>/logs/relaunch.log (the relauncher appends there too). Must not throw; if it does, it is ignored. */
  log: (line: string) => void;
  /** Electron's dialog.showErrorBox. */
  showError: (title: string, text: string) => void;
  now?: () => Date;
}

/** Electron's own words for an uncaught error in the main process, kept so the box looks as it did before. */
export const ERROR_BOX_TITLE = 'A JavaScript error occurred in the main process';

export type ErrorKind = 'uncaught exception' | 'unhandled rejection';

/** The text Electron's own box shows: "Uncaught Exception:" and the stack. */
export function errorBoxText(err: unknown): string {
  return `Uncaught Exception:\n${stackOf(err)}`;
}

function stackOf(err: unknown): string {
  if (err instanceof Error) return err.stack ?? `${err.name}: ${err.message}`;
  return String(err);
}

/** One log line for an error while quitting: the time, what it was, its message and the first lines of its stack. */
export function quitErrorLine(at: Date, kind: ErrorKind, err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const frames = err instanceof Error && err.stack ? err.stack.split('\n').slice(1, 4).map((l) => l.trim()) : [];
  const text = [message, ...frames].join(' | ').replace(/\s*[\r\n]+\s*/g, ' ');
  return `${at.toISOString()}  ${kind} while quitting (ignored, quitting goes on): ${text}`;
}

export class AppLife {
  private quitting = false;
  private readonly intervals = new Set<unknown>();
  private readonly timeouts = new Set<unknown>();
  private readonly timers: Timers;

  constructor(private readonly opts: AppLifeOptions) {
    this.timers = opts.timers ?? realTimers;
  }

  /** Whether quit has begun. */
  get isQuitting(): boolean {
    return this.quitting;
  }

  /** Runs `fn` every `ms` until quit, which clears it; a tick that fires once quitting has begun does nothing. */
  every(ms: number, fn: () => void): void {
    if (this.quitting) return;
    const handle = this.timers.setInterval(() => {
      if (!this.quitting) fn();
    }, ms);
    this.intervals.add(handle);
  }

  /**
   * A call that runs `fn` at most once every `ms` (the first call arms it, calls meanwhile join it). Quit clears a
   * pending one; one that fires anyway once quitting has begun does nothing, and no call arms one after.
   */
  debounced(ms: number, fn: () => void): () => void {
    let pending: unknown = null;
    return () => {
      if (this.quitting || pending !== null) return;
      const handle = this.timers.setTimeout(() => {
        this.timeouts.delete(handle);
        pending = null;
        if (!this.quitting) fn();
      }, ms);
      pending = handle;
      this.timeouts.add(handle);
    };
  }

  /** `fn`, doing nothing once quitting has begun: for handlers called by parts still finishing work as the app quits. */
  live<A extends unknown[]>(fn: (...args: A) => void): (...args: A) => void {
    return (...args) => {
      if (!this.quitting) fn(...args);
    };
  }

  /**
   * Quits: clears every timer, stops each part, destroys the tray, closes the store, then app.quit(), and arms the
   * grace timer that ends the process if it is still here afterwards. Only the first call does anything (the tray's
   * Quit and `ctl quit` together, or restart-self after a quit began): later ones return false and arm nothing. A part
   * whose stop throws is logged and the rest go on, so app.quit() is always reached and the grace timer always armed.
   */
  quit(steps: QuitSteps): boolean {
    if (this.quitting) return false;
    this.quitting = true;
    for (const h of this.intervals) this.timers.clearInterval(h);
    this.intervals.clear();
    for (const h of this.timeouts) this.timers.clearTimeout(h);
    this.timeouts.clear();
    for (const { name, stop } of steps.stops) this.attempt(`stopping ${name}`, stop);
    this.attempt('destroying the tray', steps.destroyTray);
    this.attempt('closing the store', steps.closeStore);
    this.attempt('quitting the app', steps.appQuit);
    // Armed after the clearing above, and kept out of `timeouts`, so nothing clears it: it is the one timer that must run.
    const graceMs = this.opts.graceMs ?? QUIT_GRACE_MS;
    this.timers.setTimeout(() => {
      this.writeLog(`${this.now().toISOString()}  still running ${graceMs / 1000} s after app.quit(): ending the process with app.exit()`);
      this.attempt('forcing the exit', steps.forceExit);
    }, graceMs);
    return true;
  }

  /**
   * The main process's uncaughtException and unhandledRejection handler. While quitting: one line in the relaunch log,
   * no box, and the process goes on quitting. Otherwise Electron's own box, as before this handler (Electron shows none
   * of its own once the app has a handler).
   */
  uncaught(err: unknown, kind: ErrorKind): void {
    if (this.quitting) {
      this.writeLog(quitErrorLine(this.now(), kind, err));
      return;
    }
    this.opts.showError(ERROR_BOX_TITLE, errorBoxText(err));
  }

  private attempt(what: string, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.writeLog(`${this.now().toISOString()}  ${what} failed (quitting goes on): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private writeLog(line: string): void {
    try {
      this.opts.log(line);
    } catch {
      // Nowhere left to say it: quitting goes on regardless.
    }
  }

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }
}
