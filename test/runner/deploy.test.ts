// The deploy recipe's steps against a scratch git repo (a bare origin, a clone that merges, and the checkout that
// deploys), with real git and real commands.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DeployStep, type DeployStepRecord, type Job, createJob } from '../../src/core/job.js';
import { type RecipeRun, deployLogOf, logsDir, newDeployLog, runRecipe } from '../../src/runner/deploy.js';
import { exec } from '../../src/runner/exec.js';

// Each step spawns git or node: slow on Windows.
vi.setConfig({ testTimeout: 30_000 });

let root: string;
let checkout: string;
let other: string;
let dataDir: string;

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function commit(cwd: string, file: string, text: string): string {
  writeFileSync(join(cwd, file), text);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-q', '-m', `change ${file}`);
  return git(cwd, 'rev-parse', 'HEAD');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-deploy-'));
  dataDir = join(root, 'data');
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  checkout = join(root, 'checkout');
  other = join(root, 'other');
  for (const dir of [checkout, other]) {
    execFileSync('git', ['clone', '-q', origin, dir]);
    git(dir, 'config', 'user.email', 'test@example.invalid');
    git(dir, 'config', 'user.name', 'Test');
    git(dir, 'checkout', '-q', '-B', 'main');
  }
  commit(checkout, 'app.txt', 'one\n');
  git(checkout, 'push', '-q', 'origin', 'main');
  git(other, 'pull', '-q', 'origin', 'main');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** Merges a change on origin's main, as GitHub would: returns the merge commit. */
function mergeOnOrigin(): string {
  const sha = commit(other, 'app.txt', 'two\n');
  git(other, 'push', '-q', 'origin', 'main');
  return sha;
}

function run(recipe: DeployStep[], sha: string, restartSelf: RecipeRun['restartSelf'] = async () => {}) {
  const progress: { steps: DeployStepRecord[]; waitingFor: number | null }[] = [];
  const logFile = newDeployLog(dataDir, 'job-1');
  const done = runRecipe(exec, {
    recipe,
    sha,
    checkout,
    trunk: 'main',
    logFile,
    onProgress: (steps, waitingFor) => progress.push({ steps, waitingFor }),
    restartSelf,
  });
  return { done, progress, logFile };
}

describe('ff-trunk', () => {
  it('fast-forwards a clean checkout on the trunk to the merge commit', async () => {
    const sha = mergeOnOrigin();
    const { done } = run([{ type: 'ff-trunk' }], sha);
    const result = await done;
    expect(result).toMatchObject({ ok: true, error: null, restart: false });
    expect(result.steps).toEqual([{ line: `ff-trunk main → ${sha.slice(0, 7)}`, state: 'ok', output: null }]);
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(sha);
    // Trimmed: git's autocrlf may check it out with CRLF.
    expect(readFileSync(join(checkout, 'app.txt'), 'utf8').trim()).toBe('two');
  });

  it('refuses a checkout with uncommitted changes, and leaves its branch and files as they were', async () => {
    const sha = mergeOnOrigin();
    const head = git(checkout, 'rev-parse', 'HEAD');
    writeFileSync(join(checkout, 'app.txt'), 'my own edit\n');
    const result = await run([{ type: 'ff-trunk' }], sha).done;
    expect(result.ok).toBe(false);
    expect(result.steps[0]?.state).toBe('failed');
    expect(result.steps[0]?.output).toContain('has uncommitted changes');
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(checkout, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
    expect(readFileSync(join(checkout, 'app.txt'), 'utf8')).toBe('my own edit\n');
  });

  it("refuses a trunk that can't fast-forward to the merge commit, and moves nothing", async () => {
    const sha = mergeOnOrigin();
    const local = commit(checkout, 'local.txt', 'not on origin\n');
    const result = await run([{ type: 'ff-trunk' }], sha).done;
    expect(result.ok).toBe(false);
    expect(result.steps[0]?.output).toContain(`can't fast-forward to ${sha.slice(0, 7)}`);
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(local);
    expect(git(checkout, 'status', '--porcelain')).toBe('');
  });

  it('refuses a checkout on another branch', async () => {
    const sha = mergeOnOrigin();
    git(checkout, 'checkout', '-q', '-b', 'side');
    const result = await run([{ type: 'ff-trunk' }], sha).done;
    expect(result.steps[0]?.output).toContain('is on side, not main');
    expect(git(checkout, 'symbolic-ref', '--short', 'HEAD')).toBe('side');
  });
});

describe('run steps', () => {
  beforeEach(() => {
    // Untracked scripts in the checkout: they don't stop ff-trunk, and they record what ran.
    writeFileSync(join(checkout, 'record.cjs'), "require('fs').appendFileSync('ran.txt', process.argv[2] + ' ' + process.cwd() + '\\n');\n");
    writeFileSync(join(checkout, 'fail.cjs'), "console.log('building'); console.error('boom: the build broke'); process.exit(3);\n");
  });

  it('runs in the checkout with <sha> filled in; stops at the first failure, keeping its output and the log', async () => {
    const sha = mergeOnOrigin();
    const recipe: DeployStep[] = [
      { type: 'run', command: 'node record.cjs <sha>' },
      { type: 'run', command: 'node fail.cjs' },
      { type: 'run', command: 'node record.cjs third' },
    ];
    const { done, progress, logFile } = run(recipe, sha);
    const result = await done;
    expect(result.ok).toBe(false);
    expect(result.error).toBe('run node fail.cjs failed');
    expect(result.steps.map((s) => s.state)).toEqual(['ok', 'failed', 'pending']);
    expect(result.steps[0]?.line).toBe(`run node record.cjs ${sha}`);
    expect(result.steps[1]?.output).toContain('boom: the build broke');
    expect(result.steps[1]?.output).toContain('exit 3');
    // The third step never ran: only the first wrote.
    const ran = readFileSync(join(checkout, 'ran.txt'), 'utf8').trim().split(/\r?\n/);
    expect(ran).toHaveLength(1);
    expect(ran[0]?.startsWith(`${sha} `)).toBe(true);
    expect(ran[0]?.toLowerCase().replace(/\\/g, '/')).toContain(checkout.toLowerCase().replace(/\\/g, '/'));
    // The whole output is in the log, under <data>/logs/.
    expect(logFile.startsWith(logsDir(dataDir))).toBe(true);
    const log = readFileSync(logFile, 'utf8');
    expect(log).toContain('building');
    expect(log).toContain('boom: the build broke');
    // Each step was reported running, then its result.
    expect(progress.map((p) => p.steps.map((s) => s.state).join(','))).toEqual(['running,pending,pending', 'ok,pending,pending', 'ok,running,pending', 'ok,failed,pending']);
  });

  it('each attempt gets its own log', () => {
    const first = newDeployLog(dataDir, 'job-1');
    const second = newDeployLog(dataDir, 'job-1');
    expect(first).not.toBe(second);
    expect(first.endsWith('deploy-job-1-1.log')).toBe(true);
    expect(second.endsWith('deploy-job-1-2.log')).toBe(true);
  });

  it('refuses anything but a sha', async () => {
    const result = await run([{ type: 'run', command: 'node record.cjs <sha>' }], 'main & echo').done;
    expect(result).toMatchObject({ ok: false, error: 'main & echo is not a commit sha' });
    expect(existsSync(join(checkout, 'ran.txt'))).toBe(false);
  });
});

describe('restart-self', () => {
  it('reports the steps it waits on, then passes and asks the caller to restart', async () => {
    const sha = mergeOnOrigin();
    const { done, progress } = run([{ type: 'ff-trunk' }, { type: 'restart-self' }], sha, async (waiting) => {
      waiting(2);
      waiting(1);
    });
    const result = await done;
    expect(result).toMatchObject({ ok: true, restart: true });
    expect(result.steps[1]?.line).toBe(`restart-self: restart ARIADNE with ${sha.slice(0, 7)}`);
    expect(progress.map((p) => p.waitingFor)).toEqual([null, null, null, 2, 1, null]);
  });

  it('fails with why when the app cannot restart itself, and asks for no restart', async () => {
    const sha = mergeOnOrigin();
    const result = await run([{ type: 'restart-self' }], sha, async () => {
      throw new Error('restart-self runs only in the app, not the dev host: restart ARIADNE by hand');
    }).done;
    expect(result).toMatchObject({ ok: false, restart: false });
    expect(result.steps[0]?.output).toContain('runs only in the app');
  });
});

describe("the window's Open log", () => {
  const withLog = (log: string | null): Job => ({
    ...createJob({ id: 'job-1', request: 'r', kind: 'build', repoPath: checkout, baseBranch: 'main' }, 'T0'),
    deploy: { sha: null, repo: 'r', restart: false, state: 'failed', steps: [], log, error: null, waitingFor: null },
  });

  it("opens only the log on the job's record, and only under <data>/logs/", () => {
    const log = newDeployLog(dataDir, 'job-1');
    expect(deployLogOf(dataDir, withLog(log))).toEqual({ path: log });
    expect(deployLogOf(dataDir, withLog(null))).toEqual({ why: 'this job has no deploy log yet' });
    mkdirSync(join(root, 'elsewhere'));
    const outside = join(root, 'elsewhere', 'x.log');
    writeFileSync(outside, '');
    expect(deployLogOf(dataDir, withLog(outside))).toHaveProperty('why');
    expect(deployLogOf(dataDir, withLog(join(logsDir(dataDir), '..', 'repos.json')))).toHaveProperty('why');
    expect(deployLogOf(dataDir, withLog(join(logsDir(dataDir), 'gone.log')))).toHaveProperty('why');
  });
});
