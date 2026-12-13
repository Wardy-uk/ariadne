// Quitting the desktop app (13 Dec 2026: restart-self hung ARIADNE behind "database is not open" error boxes, raised
// by Up next's interval and the tray's redraw timeout reading the store after quit had closed it).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AppLife, ERROR_BOX_TITLE, type QuitSteps, type Timers } from '../../src/app/quit.js';
import type { Store } from '../../src/store/store.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Timers that never fire by themselves: the test fires them, as a timer the OS ran anyway would. */
function fakeTimers(order: string[]) {
  const armed = new Map<string, () => void>();
  let n = 0;
  const timers: Timers = {
    setTimeout: (fn) => {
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
  return { timers, armed };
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
    ...over,
  };
}

function life(order: string[] = [], extra: { log?: string[]; boxes?: string[][] } = {}) {
  const { timers, armed } = fakeTimers(order);
  const l = new AppLife({
    timers,
    log: (line) => extra.log?.push(line),
    showError: (title, text) => extra.boxes?.push([title, text]),
    now: () => new Date('2026-12-13T17:42:00.000Z'),
  });
  return { l, armed };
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

  it('handles uncaught exceptions and unhandled rejections through it, before the store opens', () => {
    const exception = main.indexOf("process.on('uncaughtException', (err) => life.uncaught(err, 'uncaught exception'));");
    const rejection = main.indexOf("process.on('unhandledRejection', (reason) => life.uncaught(reason, 'unhandled rejection'));");
    expect(exception).toBeGreaterThan(-1);
    expect(rejection).toBeGreaterThan(-1);
    expect(exception).toBeLessThan(main.indexOf('new Store('));
    expect(main).toMatch(/appendFileSync\(join\(logs, 'relaunch\.log'\)/);
  });
});
