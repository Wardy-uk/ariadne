// What an installed copy needs from the runner, end to end against a scratch repo with the fake claude:
// - no Node on the laptop: the approvals hook runs on the app's own exe with ELECTRON_RUN_AS_NODE=1 (nodeEnv), set in
//   the hook's own command line in Git Bash, and still answers;
// - Restart to install follows A2's rules: restartWhenIdle holds the queue, waits while a step runs (saying how many),
//   and resolves only once none does.

import { execFileSync, spawnSync } from '../helpers/proc.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from '../../src/core/job.js';
import { Runner, type RunnerOptions, hookCommand } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';

// Each test starts real processes (git, the fake claude, Git Bash, the hook, Electron): under the whole suite's load
// they are slow to start, so the waits are long.
vi.setConfig({ testTimeout: 150_000, hookTimeout: 60_000 });

const FAKE = resolve('test/runner/fake-claude.mjs');
const HOOK = resolve('hook/permission-request.mjs');
const SAFE_REMOVE = resolve('test/runner/fake-safe-remove.mjs');
const ELECTRON = resolve('node_modules/electron/dist/electron.exe');

let root: string;
let repo: string;
let state: string;
let stores: Store[];
let runners: Runner[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-installed-'));
  repo = join(root, 'repo');
  state = join(root, 'fake');
  mkdirSync(repo);
  mkdirSync(state);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  writeFileSync(join(repo, 'README.md'), 'scratch\n');
  git('add', '.');
  git('commit', '-q', '-m', 'start');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(root, 'origin.git')]);
  git('remote', 'add', 'origin', join(root, 'origin.git'));
  git('push', '-q', 'origin', 'main');
  stores = [];
  runners = [];
});

afterEach(() => {
  for (const r of runners) r.stop();
  for (const s of stores) s.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function startRunner(script: Record<string, object[]>, extra: Partial<RunnerOptions> = {}): Promise<Runner> {
  const store = new Store(join(root, 'jobs.sqlite'));
  stores.push(store);
  const runner = new Runner({
    store,
    dataDir: join(root, 'data'),
    claude: { file: process.execPath, args: [FAKE] },
    hookScript: HOOK,
    safeRemove: SAFE_REMOVE,
    approvalTimeoutMs: 60_000,
    ...extra,
    env: { ...process.env, ...extra.env, FAKE_STATE: state, FAKE_SCRIPT: JSON.stringify(script) },
  });
  runners.push(runner);
  await runner.start();
  return runner;
}

const job = (id = 'job-1'): Job => (stores[stores.length - 1] as Store).getJob(id) as Job;

async function until(what: string, ok: () => boolean, ms = 120_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const logged = (): Record<string, unknown>[] => {
  const file = join(state, 'runs.log');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>) : [];
};

/** The Path with every folder holding a node.exe (or node) taken out. */
function pathWithoutNode(): string {
  return (process.env.PATH ?? process.env.Path ?? '')
    .split(delimiter)
    .filter((dir) => dir && !existsSync(join(dir, 'node.exe')) && !existsSync(join(dir, 'node')))
    .join(delimiter);
}

describe("the hook's command", () => {
  it('is as before with no nodeEnv', () => {
    expect(hookCommand('C:\\Program Files\\nodejs\\node.exe', 'C:\\app\\hook\\permission-request.mjs', 'http://127.0.0.1:5/permission/job-1')).toEqual({
      command: '"C:/Program Files/nodejs/node.exe" "C:/app/hook/permission-request.mjs" http://127.0.0.1:5/permission/job-1',
    });
  });

  it("with nodeEnv, sets it before the app's own exe and runs in Git Bash", () => {
    expect(
      hookCommand('C:\\Users\\x\\AppData\\Local\\Programs\\work-loop\\ARIADNE.exe', 'C:\\Users\\x\\AppData\\Local\\Programs\\work-loop\\resources\\app\\hook\\permission-request.mjs', 'http://127.0.0.1:5/permission/job-1', {
        ELECTRON_RUN_AS_NODE: '1',
      }),
    ).toEqual({
      command:
        'ELECTRON_RUN_AS_NODE=1 "C:/Users/x/AppData/Local/Programs/work-loop/ARIADNE.exe" "C:/Users/x/AppData/Local/Programs/work-loop/resources/app/hook/permission-request.mjs" http://127.0.0.1:5/permission/job-1',
      shell: 'bash',
    });
  });

  it("refuses a variable that could break the command line", () => {
    expect(() => hookCommand('n', 'h', 'u', { 'A B': '1' })).toThrow(/can't go on a hook's command line/);
    expect(() => hookCommand('n', 'h', 'u', { X: '1; rm' })).toThrow(/can't go on a hook's command line/);
  });
});

describe('an installed copy, with no Node on the Path', () => {
  it("runs the approvals hook on the app's own exe as node, and the hook still answers", async () => {
    const path = pathWithoutNode();
    expect(spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', ['node'], { env: { ...process.env, PATH: path, Path: path } }).status).not.toBe(0);
    // The "app's own exe": node here, standing in for ARIADNE.exe; ELECTRON_RUN_AS_NODE is what makes Electron one.
    const runner = await startRunner(
      { understand: [{ permission: { tool: 'Bash', input: { command: 'npm test' } }, sleepMs: 200 }] },
      { nodePath: process.execPath, nodeEnv: { ELECTRON_RUN_AS_NODE: '1' }, env: { PATH: path, Path: path } },
    );
    await runner.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo });
    await until('the card', () => job().approvals.length === 1);
    expect(runner.answerApproval(job().approvals[0]?.id ?? '', true)).toBeNull();
    await until('the decision', () => logged().some((l) => l['decision'] !== undefined));
    expect(logged().find((l) => l['decision'])?.['decision']).toEqual({ behavior: 'allow' });
    expect(logged().some((l) => l['hookFailed'] !== undefined)).toBe(false);

    const settings = JSON.parse(readFileSync(String(logged()[0]?.['settings']), 'utf8')) as { hooks: { PermissionRequest: { hooks: { command: string; shell?: string }[] }[] } };
    const hook = settings.hooks.PermissionRequest[0]?.hooks[0];
    expect(hook?.shell).toBe('bash');
    expect(hook?.command.startsWith(`ELECTRON_RUN_AS_NODE=1 "${process.execPath.replace(/\\/g, '/')}" `)).toBe(true);
  });

  it.runIf(existsSync(ELECTRON))('the hook answers when run on Electron itself as node', async () => {
    const runner = await startRunner(
      { understand: [{ permission: { tool: 'Bash', input: { command: 'npm test' } }, sleepMs: 200 }] },
      { nodePath: ELECTRON, nodeEnv: { ELECTRON_RUN_AS_NODE: '1' } },
    );
    await runner.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo });
    await until('the card', () => job().approvals.length === 1);
    expect(runner.answerApproval(job().approvals[0]?.id ?? '', false)).toBeNull();
    await until('the decision', () => logged().some((l) => l['decision'] !== undefined));
    expect(logged().find((l) => l['decision'])?.['decision']).toMatchObject({ behavior: 'deny' });
  });

  it('never gives nodeEnv to claude or the steps', async () => {
    const runner = await startRunner({ understand: [{ sleepMs: 100 }] }, { nodePath: process.execPath, nodeEnv: { ELECTRON_RUN_AS_NODE: '1' } });
    await runner.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo });
    await until('a run', () => logged().length > 0);
    // The fake records whether claude ran with the variable set: it would reach every command a step runs.
    expect(logged()[0]?.['runAsNodeInEnv']).toBe(false);
  });
});

describe('Restart to install (restartWhenIdle)', () => {
  it('holds the queue, waits while one step runs saying so, and resolves only once it ends', async () => {
    const runner = await startRunner({ understand: [{ sleepMs: 60_000 }] }, { restartPollMs: 50 });
    await runner.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo });
    await until('job-1 running', () => job().running && logged().length === 1);

    const counts: number[] = [];
    let idle = false;
    const waiting = runner.restartWhenIdle('update', (n) => counts.push(n)).then(() => (idle = true));

    // A job queued meanwhile doesn't start, and nothing installs while the step runs.
    await runner.add({ id: 'job-2', request: 'Another change', kind: 'build', repoPath: repo });
    await new Promise((r) => setTimeout(r, 500));
    expect(idle).toBe(false);
    expect(counts.length).toBeGreaterThan(0);
    expect(new Set(counts)).toEqual(new Set([1]));
    expect(job('job-2').stage).toBe('queued');
    expect(job('job-2').running).toBe(false);

    // The step ends: the wait is over, and the hold stays on (the app is about to quit for the installer).
    expect(runner.dispatch('job-1', { type: 'Cancel' })).toBeNull();
    await waiting;
    expect(idle).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(job('job-2').stage).toBe('queued');

    // A restart that doesn't happen lets the queue go again.
    runner.releaseHold('update');
    await until('job-2 to start', () => job('job-2').stage !== 'queued');
  });

  it('rejects if the runner stops meanwhile, so nothing installs as the app quits', async () => {
    const runner = await startRunner({ understand: [{ sleepMs: 60_000 }] }, { restartPollMs: 50 });
    await runner.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo });
    await until('job-1 running', () => job().running);
    const waiting = runner.restartWhenIdle('update', () => {});
    runner.stop();
    await expect(waiting).rejects.toThrow(/stopping/);
  });
});
