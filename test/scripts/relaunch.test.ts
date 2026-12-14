// restart-self's relauncher (scripts/relaunch-lib.mjs) with a fake spawn, a fake clock and a fake child: how it starts
// the app's command (hidden, not detached, output on pipes), that the output reaches the log, and that it stays
// running until the command ends. No real process is started here.

import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { OLD_APP_WAIT_MS, type RelaunchTools, runRelaunch } from '../../scripts/relaunch-lib.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts: string[]): string => readFileSync(join(ROOT, ...parts), 'utf8');

/** A child process with real stdout and stderr streams, ended by hand. */
class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  /** Exits, then ends both pipes and emits close, as Node does when nothing else holds the pipes. */
  end(code: number | null, signal: string | null = null): void {
    this.emit('exit', code, signal);
    let open = 2;
    const done = (): void => {
      if (--open === 0) setImmediate(() => this.emit('close', code, signal));
    };
    this.stdout.on('end', done);
    this.stderr.on('end', done);
    this.stdout.end();
    this.stderr.end();
  }
}

interface Spawned {
  file: string;
  args: string[];
  options: SpawnOptions;
  child: FakeChild;
}

function fakeRelaunch(f: { aliveFor?: number; platform?: NodeJS.Platform } = {}) {
  let clock = Date.parse('2026-12-13T10:00:00.000Z');
  const start = clock;
  const log: string[] = [];
  const spawned: Spawned[] = [];
  const tools: RelaunchTools = {
    spawn: (file, args, options) => {
      const child = new FakeChild();
      spawned.push({ file, args, options, child });
      return child as unknown as ChildProcess;
    },
    alive: () => clock - start < (f.aliveFor ?? 0),
    append: (text) => log.push(text),
    now: () => clock,
    // The clock jumps, but the sleep still yields a turn, so stream events already under way come first, as they do.
    sleep: async (ms) => {
      clock += ms;
      await new Promise((r) => setImmediate(r));
    },
    platform: f.platform ?? 'win32',
  };
  return { tools, log, spawned, text: () => log.join('') };
}

/** Lets pending stream and timer callbacks run. */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 10));

/** Whether a promise is still pending. */
async function pending(p: Promise<unknown>): Promise<boolean> {
  const marker = Symbol('pending');
  return (await Promise.race([p, settle().then(() => marker)])) === marker;
}

/** Runs the relauncher until it has spawned the app's command. */
async function started(f: Parameters<typeof fakeRelaunch>[0] = {}) {
  const t = fakeRelaunch(f);
  const run = runRelaunch(['4242', 'C:\\ariadne', 'C:\\data\\logs\\relaunch.log'], t.tools);
  for (let i = 0; i < 100 && t.spawned.length === 0; i++) await settle();
  expect(t.spawned).toHaveLength(1);
  return { ...t, run, call: t.spawned[0]! };
}

describe('starting the app again', () => {
  it('waits for the old app to go, then runs npm run app in the checkout, hidden and not detached', async () => {
    const t = await started({ aliveFor: 3000 });
    expect(t.call.file).toBe('cmd.exe');
    expect(t.call.args).toEqual(['/d', '/s', '/c', '"npm run app"']);
    expect(t.call.options.cwd).toBe('C:\\ariadne');
    expect(t.call.options.windowsHide).toBe(true);
    expect(t.call.options.windowsVerbatimArguments).toBe(true);
    // Detached would give npm a new, visible console: closing it ends ARIADNE.
    expect(t.call.options.detached ?? false).toBe(false);
    expect(t.text()).toMatch(/the old app \(pid 4242\) has exited: npm run app in C:\\ariadne\n/);
  });

  it('runs npm itself off Windows', async () => {
    const t = await started({ platform: 'linux' });
    expect([t.call.file, t.call.args]).toEqual(['npm', ['run', 'app']]);
    expect(t.call.options.detached ?? false).toBe(false);
  });

  it('inherits no file descriptor, so Node starts it with no console window', async () => {
    const t = await started();
    const stdio = t.call.options.stdio;
    expect(Array.isArray(stdio)).toBe(true);
    for (const entry of stdio as unknown[]) expect(['ignore', 'pipe']).toContain(entry);
    expect(stdio).toEqual(['ignore', 'pipe', 'pipe']);
  });
});

describe('the start line', () => {
  it('is the first line, with its own pid, the old app\'s pid, the checkout and the platform', async () => {
    const t = fakeRelaunch({ aliveFor: 3000 });
    t.tools.pid = 9876;
    const run = runRelaunch(['4242', 'C:\\ariadne', 'C:\\data\\logs\\relaunch.log'], t.tools);
    for (let i = 0; i < 100 && t.spawned.length === 0; i++) await settle();
    expect(t.log[0]).toBe(
      '2026-12-13T10:00:00.000Z  relauncher started (pid 9876, win32): waiting for the old app (pid 4242) to exit, then npm run app in C:\\ariadne\n',
    );
    expect(t.log[1]).toMatch(/the old app \(pid 4242\) has exited/);
    t.spawned[0]?.child.end(0);
    await run;
  });

  it('is written before the wait: an old app that never exits, or a relauncher killed while waiting, still leaves it', async () => {
    // Alive for ever: only the first poll runs before the relauncher is "killed" (the sleep never returns).
    const t = fakeRelaunch({ aliveFor: Number.MAX_SAFE_INTEGER });
    let polls = 0;
    t.tools.sleep = () => {
      polls += 1;
      return new Promise<void>(() => {});
    };
    void runRelaunch(['4242', 'C:\\ariadne', 'L'], t.tools);
    await settle();
    expect(polls).toBe(1);
    expect(t.log).toHaveLength(1);
    expect(t.text()).toMatch(/relauncher started .*waiting for the old app \(pid 4242\) to exit/);
    expect(t.spawned).toEqual([]);
  });

  it('is still the first line when the old app never exits in time, ahead of the give-up line', async () => {
    const t = fakeRelaunch({ aliveFor: OLD_APP_WAIT_MS + 60_000 });
    expect(await runRelaunch(['4242', 'C:\\ariadne', 'L'], t.tools)).toBe(1);
    expect(t.log).toHaveLength(2);
    expect(t.log[0]).toMatch(/relauncher started/);
    expect(t.log[1]).toMatch(/still running after two minutes/);
  });

  it('says unknown when the host gave no pid, and writes none for bad arguments (the usage line is then the only one)', async () => {
    const t = await started();
    expect(t.log[0]).toContain('relauncher started (pid unknown, win32)');
    t.call.child.end(0);
    await t.run;
    const bad = fakeRelaunch();
    await runRelaunch(['x'], bad.tools);
    expect(bad.log).toHaveLength(1);
    expect(bad.log[0]).toMatch(/usage/);
  });

  it('relaunch.mjs gives its own pid', () => {
    expect(read('scripts', 'relaunch.mjs')).toMatch(/pid: process\.pid,/);
  });
});

describe('the log', () => {
  it("gets the command's stdout and stderr as they come, after the has-exited line", async () => {
    const t = await started();
    t.call.child.stdout.write('> work-loop@0.1.0 app\nbuilt dist/app\n');
    await settle();
    t.call.child.stderr.write('boom: something on stderr\n');
    await settle();
    t.call.child.stdout.write('the app says hello\n');
    t.call.child.end(0);
    expect(await t.run).toBe(0);
    const text = t.text();
    const exited = text.indexOf('has exited');
    const built = text.indexOf('built dist/app');
    const boom = text.indexOf('boom: something on stderr');
    const hello = text.indexOf('the app says hello');
    const ended = text.indexOf('npm run app ended (code 0)');
    expect(exited).toBeGreaterThanOrEqual(0);
    expect(built).toBeGreaterThan(exited);
    expect(boom).toBeGreaterThan(built);
    expect(hello).toBeGreaterThan(boom);
    expect(ended).toBeGreaterThan(hello);
  });
});

describe('staying with the app', () => {
  it('keeps running until the command ends, then logs its exit code and returns it', async () => {
    const t = await started();
    expect(await pending(t.run)).toBe(true);
    t.call.child.stdout.write('built dist/app\n');
    await settle();
    expect(await pending(t.run)).toBe(true);
    expect(t.text()).not.toMatch(/ended/);
    t.call.child.end(3);
    expect(await t.run).toBe(3);
    expect(t.text()).toMatch(/npm run app ended \(code 3\)\n$/);
  });

  it('ends once the command exits, though a later process still holds its pipes open', async () => {
    // The app hands its pipes on to the next restart's relauncher, so they may never close: close never comes.
    const t = await started();
    t.call.child.stdout.write('built dist/app\n');
    await settle();
    t.call.child.emit('exit', 0, null);
    expect(await t.run).toBe(0);
    expect(t.text()).toMatch(/built dist\/app\n[^\n]*npm run app ended \(code 0\)\n$/);
    expect(t.call.child.stdout.destroyed).toBe(true);
    expect(t.call.child.stderr.destroyed).toBe(true);
  });

  it('logs a command ended by a signal and returns 1', async () => {
    const t = await started();
    t.call.child.end(null, 'SIGTERM');
    expect(await t.run).toBe(1);
    expect(t.text()).toMatch(/npm run app ended \(signal SIGTERM\)\n$/);
  });
});

describe('as before', () => {
  it('writes the usage line and returns 2 for bad arguments, starting nothing', async () => {
    for (const argv of [[], ['x', 'C:\\ariadne'], ['0', 'C:\\ariadne'], ['12']]) {
      const t = fakeRelaunch();
      expect(await runRelaunch(argv, t.tools)).toBe(2);
      expect(t.text()).toMatch(/usage: relaunch\.mjs <pid> <checkout> <log file>; got /);
      expect(t.spawned).toEqual([]);
    }
  });

  it('starts nothing, says so and returns 1 when the old app is still there after two minutes', async () => {
    const t = fakeRelaunch({ aliveFor: OLD_APP_WAIT_MS + 60_000 });
    expect(await runRelaunch(['4242', 'C:\\ariadne', 'L'], t.tools)).toBe(1);
    expect(t.text()).toMatch(/the old app \(pid 4242\) is still running after two minutes: not starting another\. Start ARIADNE by hand\.\n$/);
    expect(t.spawned).toEqual([]);
  });

  it("writes a spawn error to the log and returns 1", async () => {
    const t = await started();
    t.call.child.emit('error', new Error('spawn cmd.exe ENOENT'));
    expect(await t.run).toBe(1);
    expect(t.text()).toMatch(/couldn't start npm run app: spawn cmd\.exe ENOENT\n/);
  });

  it('stamps its own lines with the time', async () => {
    const t = fakeRelaunch();
    await runRelaunch([], t.tools);
    expect(t.log[0]).toMatch(/^2026-12-13T10:00:00\.000Z {2}usage/);
  });
});

describe('the entry and the app', () => {
  it('relaunch.mjs runs the lib with the real spawn and appends to the log file', () => {
    const entry = read('scripts', 'relaunch.mjs');
    expect(entry).toContain("from './relaunch-lib.mjs'");
    expect(entry).toMatch(/process\.exit\(await runRelaunch\(argv, \{\s*spawn,/);
    expect(entry).toContain('appendFileSync(logFile, text)');
    expect(entry.replace(/^\s*\/\/.*$/gm, '')).not.toMatch(/detached|unref/);
  });

  it("main.ts finds node with where.exe hidden: the app has no console, so it would get a visible one", () => {
    const main = read('src', 'app', 'main.ts');
    expect(main).toMatch(/execFileSync\('where\.exe', \['node'\], \{[^}]*windowsHide: true[^}]*\}\)/);
  });
});
