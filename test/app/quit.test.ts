// Quitting the desktop app (13 Dec 2026: restart-self hung ARIADNE behind "database is not open" error boxes, raised
// by Up next's interval and the tray's redraw timeout reading the store after quit had closed it).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { AppLife, ERROR_BOX_TITLE, QUIT_GRACE_MS, type QuitSteps, type Timers } from '../../src/app/quit.js';
import type { Store } from '../../src/store/store.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The grace period these tests give AppLife, so its timer is told apart from the ones quit clears. */
const GRACE = 4242;

/** Timers that never fire by themselves: the test fires them, as a timer the OS ran anyway would. */
function fakeTimers(order: string[]) {
  const armed = new Map<string, () => void>();
  /** The grace timer(s) quit arms after app.quit(): kept apart, as quit never clears it. */
  const graces: { ms: number; fn: () => void }[] = [];
  let n = 0;
  const timers: Timers = {
    setTimeout: (fn, ms) => {
      if (ms === GRACE) {
        graces.push({ ms, fn });
        return `grace-${graces.length}`;
      }
      const h = `timeout-${++n}`;
      armed.set(h, fn);
      return h;
    },
    clearTimeout: (h) => {
      order.push(`clear ${String(h)}`);
      armed.delete(h as string);
    },
    setInterval: (fn) => {
      const h = `interval-${++n}`;
      armed.set(h, fn);
      return h;
    },
    clearInterval: (h) => {
      order.push(`clear ${String(h)}`);
      armed.delete(h as string);
    },
  };
  return { timers, armed, graces };
}

/** A store that fails the test on any call at all. */
function storeThatMustNotBeCalled(): Store {
  return new Proxy({} as Store, {
    get: (_t, prop) => {
      throw new Error(`the store was called (${String(prop)}) after quit began`);
    },
  });
}

function steps(order: string[], over: Partial<QuitSteps> = {}): QuitSteps {
  return {
    stops: [
      { name: 'Up next', stop: () => order.push('stop Up next') },
      { name: 'the runner', stop: () => order.push('stop the runner') },
    ],
    destroyTray: () => order.push('destroy tray'),
    closeStore: () => order.push('close store'),
    appQuit: () => order.push('app.quit'),
    forceExit: () => order.push('app.exit'),
    ...over,
  };
}

function life(order: string[] = [], extra: { log?: string[]; boxes?: string[][] } = {}) {
  const { timers, armed, graces } = fakeTimers(order);
  const l = new AppLife({
    timers,
    graceMs: GRACE,
    log: (line) => extra.log?.push(line),
    showError: (title, text) => extra.boxes?.push([title, text]),
    now: () => new Date('2026-12-13T17:42:00.000Z'),
  });
  return { l, armed, graces };
}

describe('quit', () => {
  it("clears Up next's interval and the pending tray redraw, stops Up next and destroys the tray, all before the store closes", () => {
    const order: string[] = [];
    const { l } = life(order);
    l.every(30 * 60_000, () => order.push('up next refresh'));
    const redraw = l.debounced(100, () => order.push('tray update'));
    redraw();
    expect(l.quit(steps(order))).toBe(true);
    expect(order).toEqual(['clear interval-1', 'clear timeout-2', 'stop Up next', 'stop the runner', 'destroy tray', 'close store', 'app.quit']);
  });

  it('does nothing when called again: the store is closed once, and nothing throws', () => {
    const order: string[] = [];
    const { l } = life(order);
    let closes = 0;
    const s = steps(order, { closeStore: () => (closes += 1) });
    expect(l.quit(s)).toBe(true);
    expect(() => l.quit(s)).not.toThrow();
    expect(l.quit(s)).toBe(false);
    expect(closes).toBe(1);
    expect(order.filter((o) => o === 'app.quit')).toHaveLength(1);
  });

  it('a part whose stop throws is logged, and the rest still stop, the store closes and app.quit is reached', () => {
    const order: string[] = [];
    const log: string[] = [];
    const { l } = life(order, { log });
    l.quit(
      steps(order, {
        stops: [
          { name: 'Setup', stop: () => { throw new Error('boom'); } },
          { name: 'the runner', stop: () => order.push('stop the runner') },
        ],
      }),
    );
    expect(order).toEqual(['stop the runner', 'destroy tray', 'close store', 'app.quit']);
    expect(log).toEqual([expect.stringContaining('stopping Setup failed (quitting goes on): boom')]);
  });
});

describe('quitting ends the process (14 Dec 2026: the main process stayed alive after ctl quit and the tray\'s Quit)', () => {
  it('after app.quit() it arms one grace timer; fired, with the process still there, it calls forceExit exactly once', () => {
    const order: string[] = [];
    const { l, graces } = life(order);
    l.quit(steps(order));
    expect(order).toEqual(['stop Up next', 'stop the runner', 'destroy tray', 'close store', 'app.quit']);
    expect(graces).toHaveLength(1);
    expect(graces[0]?.ms).toBe(GRACE);
    expect(order).not.toContain('app.exit');
    graces[0]?.fn();
    expect(order.filter((o) => o === 'app.exit')).toHaveLength(1);
    expect(order.at(-1)).toBe('app.exit');
  });

  it('with real timers the default grace is a few seconds: not forced a moment before it, forced at it', () => {
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      const l = new AppLife({ log: () => {}, showError: () => {} });
      l.quit(steps(order));
      vi.advanceTimersByTime(QUIT_GRACE_MS - 1);
      expect(order).not.toContain('app.exit');
      vi.advanceTimersByTime(1);
      expect(order.filter((o) => o === 'app.exit')).toHaveLength(1);
      vi.advanceTimersByTime(60_000);
      expect(order.filter((o) => o === 'app.exit')).toHaveLength(1);
      expect(QUIT_GRACE_MS).toBeGreaterThanOrEqual(3000);
      expect(QUIT_GRACE_MS).toBeLessThanOrEqual(10_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says in the relaunch log that it forced the exit, so a live run shows it was needed', () => {
    const log: string[] = [];
    const { l, graces } = life([], { log });
    l.quit(steps([]));
    expect(log).toEqual([]);
    graces[0]?.fn();
    expect(log).toEqual([expect.stringMatching(/still running 4\.242 s after app\.quit\(\): ending the process with app\.exit\(\)/)]);
  });

  it('a stop that throws, or a closeStore that throws, still calls app.quit and still forces the exit', () => {
    for (const over of [
      { stops: [{ name: 'Setup', stop: () => { throw new Error('boom'); } }] },
      { closeStore: () => { throw new Error('database is locked'); } },
      { destroyTray: () => { throw new Error('tray gone'); } },
    ] satisfies Partial<QuitSteps>[]) {
      const order: string[] = [];
      const { l, graces } = life(order);
      expect(l.quit(steps(order, over))).toBe(true);
      expect(order).toContain('app.quit');
      expect(graces).toHaveLength(1);
      graces[0]?.fn();
      expect(order.filter((o) => o === 'app.exit')).toHaveLength(1);
    }
  });

  it('even app.quit() throwing leaves the forced exit armed', () => {
    const order: string[] = [];
    const { l, graces } = life(order);
    l.quit(steps(order, { appQuit: () => { throw new Error('app.quit failed'); } }));
    graces[0]?.fn();
    expect(order).toContain('app.exit');
  });

  it('a forceExit that throws is logged, never raised', () => {
    const log: string[] = [];
    const { l, graces } = life([], { log });
    l.quit(steps([], { forceExit: () => { throw new Error('exit failed'); } }));
    expect(() => graces[0]?.fn()).not.toThrow();
    expect(log.join('\n')).toContain('forcing the exit failed');
  });

  it('a second quit arms no second grace timer and so forces no second exit', () => {
    const order: string[] = [];
    const { l, graces } = life(order);
    const s = steps(order);
    expect(l.quit(s)).toBe(true);
    expect(l.quit(s)).toBe(false);
    expect(l.quit(s)).toBe(false);
    expect(graces).toHaveLength(1);
    graces[0]?.fn();
    expect(order.filter((o) => o === 'app.exit')).toHaveLength(1);
  });

  it("quit's own clearing of the armed timers never touches the grace timer", () => {
    const order: string[] = [];
    const { l, armed, graces } = life(order);
    l.every(1000, () => {});
    l.debounced(100, () => {})();
    expect(armed.size).toBe(2);
    l.quit(steps(order));
    // The two armed timers were cleared; the grace timer was armed after, and nothing cleared it.
    expect(order.filter((o) => o.startsWith('clear '))).toHaveLength(2);
    expect(order.some((o) => o.includes('grace'))).toBe(false);
    expect(armed.size).toBe(0);
    expect(graces).toHaveLength(1);
  });
});

describe('a timer or handler that fires once quitting has begun', () => {
  it('does nothing and reaches no store call: the tray redraw, the Up next tick and a handler such as Setup\'s change', () => {
    const store = storeThatMustNotBeCalled();
    const { l, armed } = life();
    const fired: string[] = [];
    l.every(30 * 60_000, () => {
      fired.push('up next');
      store.confirmedAccounts();
    });
    const redraw = l.debounced(100, () => {
      fired.push('tray');
      store.allJobs();
    });
    const setupChanged = l.live(() => {
      fired.push('setup');
      store.confirmedAccounts();
    });
    redraw();
    // The callbacks as armed, kept before quit clears them: a timer the OS fires anyway runs exactly these.
    const callbacks = [...armed.values()];
    l.quit(steps([]));
    expect(() => {
      for (const fn of callbacks) fn();
      setupChanged();
      redraw();
    }).not.toThrow();
    expect(fired).toEqual([]);
    expect(armed.size).toBe(0);
  });

  it('nothing arms a new timer once quitting has begun', () => {
    const { l, armed } = life();
    const redraw = l.debounced(100, () => {});
    l.quit(steps([]));
    redraw();
    l.every(1000, () => {});
    expect(armed.size).toBe(0);
  });

  it('before quit, the debounce runs once per burst and the interval ticks', () => {
    const { l, armed } = life();
    const fired: string[] = [];
    const redraw = l.debounced(100, () => fired.push('tray'));
    redraw();
    redraw();
    expect(armed.size).toBe(1);
    // A timeout runs once and is gone, as a real one is.
    for (const [h, fn] of [...armed]) {
      armed.delete(h);
      fn();
    }
    redraw();
    expect(armed.size).toBe(1);
    expect(fired).toEqual(['tray']);
    l.every(1000, () => fired.push('tick'));
    const tick = [...armed].find(([h]) => h.startsWith('interval'))?.[1];
    tick?.();
    tick?.();
    expect(fired).toEqual(['tray', 'tick', 'tick']);
  });
});

describe('an uncaught error in the main process', () => {
  it('while quitting: one line with its message in the relaunch log, no error box, and quitting goes on', () => {
    const order: string[] = [];
    const log: string[] = [];
    const boxes: string[][] = [];
    const { l } = life(order, { log, boxes });
    // An error thrown by a stop as quit runs: quit carries on to app.quit.
    l.quit(
      steps(order, {
        stops: [
          {
            name: 'the runner',
            stop: () => {
              l.uncaught(new Error('database is not open'), 'uncaught exception');
              l.uncaught(new Error('a promise nobody caught'), 'unhandled rejection');
            },
          },
        ],
      }),
    );
    expect(boxes).toEqual([]);
    expect(order).toContain('app.quit');
    expect(log).toHaveLength(2);
    expect(log[0]).toMatch(/^2026-12-13T17:42:00\.000Z {2}uncaught exception while quitting .*database is not open/);
    expect(log[1]).toContain('unhandled rejection while quitting');
    expect(log[1]).toContain('a promise nobody caught');
    for (const line of log) expect(line).not.toContain('\n');
  });

  it('while quitting, a log that throws is ignored too', () => {
    const { timers } = fakeTimers([]);
    const boxes: string[][] = [];
    const l = new AppLife({ timers, log: () => { throw new Error('disk full'); }, showError: (t, x) => boxes.push([t, x]) });
    l.quit(steps([]));
    expect(() => l.uncaught(new Error('late'), 'uncaught exception')).not.toThrow();
    expect(boxes).toEqual([]);
  });

  it("when not quitting: Electron's own error box, as before, and nothing in the log", () => {
    const log: string[] = [];
    const boxes: string[][] = [];
    const { l } = life([], { log, boxes });
    const err = new Error('something broke');
    l.uncaught(err, 'uncaught exception');
    l.uncaught('a plain rejection', 'unhandled rejection');
    expect(log).toEqual([]);
    expect(boxes).toEqual([
      [ERROR_BOX_TITLE, `Uncaught Exception:\n${err.stack}`],
      [ERROR_BOX_TITLE, 'Uncaught Exception:\na plain rejection'],
    ]);
  });
});

describe('main.ts quits through it', () => {
  const main = readFileSync(join(ROOT, 'src', 'app', 'main.ts'), 'utf8');
  /** main.ts without its comment-only lines. */
  const code = main.replace(/^\s*(\/\/|\/\*|\*).*$/gm, '');
  const quitFn = main.slice(main.indexOf('function quit(): void {'), main.indexOf('\n}\n', main.indexOf('function quit(): void {')));

  it('arms no timer of its own: Up next\'s interval and the redraw go through it, so quit clears them', () => {
    expect(main).not.toMatch(/\bsetTimeout\(|\bsetInterval\(/);
    expect(main).toMatch(/life\.every\(UP_NEXT_EVERY_MS, /);
    expect(main).toMatch(/const redraw = life\.debounced\(100, /);
  });

  it('stops Up next first, destroys and forgets the tray, and closes the store only in closeStore, once', () => {
    expect(quitFn).toMatch(/life\.quit\(/);
    const stops = quitFn.slice(quitFn.indexOf('stops: ['), quitFn.indexOf('destroyTray'));
    expect(stops.indexOf('upNext.stop()')).toBeGreaterThan(-1);
    expect(stops.indexOf('upNext.stop()')).toBeLessThan(stops.indexOf('runner.stop()'));
    expect(quitFn).toMatch(/destroyTray: \(\) => \{\s*tray\?\.destroy\(\);\s*tray = null;/);
    expect(quitFn).toMatch(/closeStore: \(\) => store\.close\(\)/);
    expect(main.match(/store\.close\(\)/g)).toHaveLength(1);
  });

  it('handlers that can still fire as it quits check quitting first', () => {
    for (const fn of ['function setupChanged(): void {', 'function noteActivity(jobId: string, text: string): void {', 'function updateTray(): void {', 'onChange: (job) => {']) {
      const at = main.indexOf(fn);
      expect(at, fn).toBeGreaterThan(-1);
      expect(main.slice(at, at + 250), fn).toContain('life.isQuitting');
    }
  });

  it('passes the forced exit through life.quit: app.exit(0), after app.quit()', () => {
    expect(quitFn).toMatch(/appQuit: \(\) => app\.quit\(\)/);
    expect(quitFn).toMatch(/forceExit: \(\) => app\.exit\(0\)/);
    expect(quitFn.indexOf('appQuit:')).toBeLessThan(quitFn.indexOf('forceExit:'));
    // Nothing else in main.ts ends the process by itself, apart from a failed --smoke-check (smokeWatch's one `finish`,
    // which writes its line first: test/app/smoke.test.ts).
    expect(code.match(/\bapp\.exit\(/g)).toHaveLength(2);
  });

  it("the tray's Quit, ctl quit and restart-self's quit are the one quit(), and there is no other way to quit", () => {
    expect(main).toMatch(/trayMenu\(\{[^}]*quit: \(\) => quit\(\) \}\)/);
    expect(main).toMatch(/const command = control\(runner, store, quit, /);
    const restart = main.slice(main.indexOf('function restartFrom('), main.indexOf('/** Opens a folder in a new VS Code window.'));
    expect(restart.match(/\bquit\(\)/g)?.length).toBeGreaterThanOrEqual(2);
    expect(code.match(/life\.quit\(/g)).toHaveLength(1);
    expect(code.match(/\bapp\.quit\(\)/g)).toHaveLength(2); // the lost single-instance lock at startup, and quit()'s appQuit
    const control = readFileSync(join(ROOT, 'src', 'control.ts'), 'utf8');
    expect(control).toMatch(/case 'quit':\s*setTimeout\(quit, 100\)/);
  });

  it('closing the window only hides it while not quitting; while quitting it does not stop the close', () => {
    const close = main.slice(main.indexOf("w.on('close', (e) => {"), main.indexOf("w.on('closed'"));
    expect(close.indexOf('if (life.isQuitting) return;')).toBeGreaterThan(-1);
    expect(close.indexOf('if (life.isQuitting) return;')).toBeLessThan(close.indexOf('e.preventDefault()'));
    expect(close).toMatch(/e\.preventDefault\(\);\s*w\.hide\(\);/);
    // A tray app: the last window closing quits nothing.
    expect(main).toMatch(/app\.on\('window-all-closed', \(\) => \{\}\)/);
  });

  it('watches for a stalled event loop through life.every, writing to the relaunch log', () => {
    const watch = main.slice(main.indexOf('new StallWatch('), main.indexOf('// An update staged'));
    expect(watch).toMatch(/life\.every\(STALL_CHECK_MS, /);
    expect(watch).toMatch(/stall\.tick\(\)/);
    expect(watch).toMatch(/relaunchLog\(line\)/);
  });

  it('handles uncaught exceptions and unhandled rejections through it, before the store opens', () => {
    const exception = main.indexOf("process.on('uncaughtException', (err) => life.uncaught(err, 'uncaught exception'));");
    const rejection = main.indexOf("process.on('unhandledRejection', (reason) => life.uncaught(reason, 'unhandled rejection'));");
    expect(exception).toBeGreaterThan(-1);
    expect(rejection).toBeGreaterThan(-1);
    expect(exception).toBeLessThan(main.indexOf('new Store('));
    expect(main).toMatch(/appendFileSync\(join\(logs, 'relaunch\.log'\)/);
  });
});
