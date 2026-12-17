// The engine's keep going and a restart's hold: a host given restartApp holds the queue for a restart, and keep going
// must add nothing meanwhile, as in the desktop app (main.ts passes `held` and `onHoldEnded`), and look again after.

import { execFileSync } from '../helpers/proc.mjs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Engine, createEngine, hostRepos } from '../../src/engine/index.js';

vi.setConfig({ testTimeout: 30_000 });

const FAKE = resolve('test/runner/fake-claude.mjs');

let root: string;
let repo: string;
let data: string;
let engines: Engine[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ariadne-hold-'));
  repo = join(root, 'repo');
  data = join(root, 'data');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo }).toString().trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  writeFileSync(join(repo, 'README.md'), 'scratch\n');
  git('add', '.');
  git('commit', '-q', '-m', 'start');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(root, 'origin.git')]);
  git('remote', 'add', 'origin', join(root, 'origin.git'));
  git('push', '-q', 'origin', 'main');
  engines = [];
});

afterEach(() => {
  for (const e of engines) e.stop();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("the engine's keep going during a restart's hold", () => {
  it('adds no planned job while a restart holds the queue, and adds it once the hold ends', async () => {
    mkdirSync(join(data, 'projects'), { recursive: true });
    writeFileSync(
      join(data, 'projects', 'p.json'),
      JSON.stringify({ name: 'P', goal: 'Prove the hold', phases: [{ name: 'One', jobs: [{ id: 'A', request: 'Do A', repo: 'scratch', doneWhen: 'A' }] }] }),
    );
    const hostHeard = vi.fn();
    const e = createEngine({
      dataDir: data,
      claude: { file: process.execPath, args: [FAKE] },
      env: { ...process.env, FAKE_STATE: join(root, 'fake'), FAKE_SCRIPT: JSON.stringify({ understand: [{ sleepMs: 20_000 }] }) },
      repos: hostRepos({ [repo]: { protectTrunk: false, askOnStartup: false, name: 'scratch' } }),
      restartApp: () => {},
      onHoldEnded: hostHeard,
    });
    engines.push(e);
    await e.start();
    expect(e.projects.view('P')?.phases[0]?.jobs[0]?.state).toBe('offered');

    // A restart holds the queue (nothing runs, so its wait resolves at once and the hold stays on until the app quits).
    await e.runner.restartWhenIdle('update', () => {});
    expect(e.runner.restartHeld()).toBe(true);

    e.store.setKeepGoing('P', true, new Date().toISOString());
    await e.projects.tick();
    await new Promise((r) => setTimeout(r, 300));
    expect(e.jobs().map((j) => j.project?.plannedId)).toEqual([]);

    // The hold ends without a restart: the host hears of it and keep going looks again by itself.
    e.runner.releaseHold('update');
    expect(hostHeard).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 100 && e.jobs().length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    expect(e.jobs().map((j) => j.project?.plannedId)).toEqual(['A']);
  });
});
