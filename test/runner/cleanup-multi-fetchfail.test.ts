import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createJob } from '../../src/core/job.js';
import { exec as realExec } from '../../src/runner/exec.js';
import { Runner } from '../../src/runner/runner.js';
import { Store, type Workspace } from '../../src/store/store.js';
import { execFileSync } from '../helpers/proc.mjs';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });
const SAFE_REMOVE = resolve('scripts/safe-remove/safe-remove.cjs');
let root: string;
let store: Store;
let runner: Runner;

function repo(name: string): string {
  const path = join(root, name);
  mkdirSync(path);
  const git = (...a: string[]) => execFileSync('git', a, { cwd: path }).toString().trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.invalid');
  git('config', 'user.name', 'T');
  writeFileSync(join(path, 'README.md'), name);
  git('add', '.');
  git('commit', '-q', '-m', 'start');
  const bare = join(root, `${name}.git`);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  git('remote', 'add', 'origin', bare);
  git('push', '-q', 'origin', 'main');
  return path;
}

afterEach(() => {
  runner?.stop();
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('a two-repo job whose second repo failed before its row was written', () => {
  it('Cancel still deletes the primary branch the job made', async () => {
    root = mkdtempSync(join(tmpdir(), 'work-loop-ff-'));
    const a = repo('alpha');
    const b = repo('beta');
    const data = join(root, 'data');
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, 'repos.json'), JSON.stringify({ [a]: { name: 'alpha' }, [b]: { name: 'beta' } }));
    store = new Store(join(root, 'jobs.sqlite'));
    runner = new Runner({ store, dataDir: data, claude: { file: process.execPath, args: [] }, hookScript: join(root, 'h.mjs'), safeRemove: SAFE_REMOVE, approvalTimeoutMs: 60_000, exec: realExec });
    const single = createJob({ id: 'job-ff', request: 'x', kind: 'build', repoPath: a, baseBranch: 'main' }, '2026-12-23T10:00:00.000Z');
    const job = { ...single, stage: 'building' as const, extras: [{ name: 'beta', repoPath: b, baseBranch: 'main', prRemote: 'nosuchremote', after: null }] };
    store.saveJob(job);
    await expect((runner as unknown as { workspace(j: typeof job): Promise<Workspace> }).workspace(job)).rejects.toThrow();
    expect(store.getWorkspaces('job-ff')).toHaveLength(1);
    runner.dispatch('job-ff', { type: 'Cancel' });
    await runner.settled('job-ff');
    expect(existsSync(join(root, 'data', 'work', 'jobs', 'job-ff', 'alpha'))).toBe(false);
    const has = (() => {
      try {
        execFileSync('git', ['rev-parse', '--verify', '-q', 'refs/heads/work-loop/job-ff'], { cwd: a });
        return true;
      } catch {
        return false;
      }
    })();
    expect(has).toBe(false);
  });
});
