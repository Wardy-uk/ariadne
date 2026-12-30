// Delivery accounting through the real Runner with the fake claude: a one-of-five-parts build lands Partial and waits on Nick, a
// build with no Done-when report is stopped with that reason, a report naming a file the diff lacks is shown unverified, and a fully
// met build behaves as it always did.

import { execFileSync } from '../helpers/proc.mjs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { unmetOf, unverifiedOf } from '../../src/core/delivery.js';
import { type Job, waitsOnYou } from '../../src/core/job.js';
import { Runner } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';

vi.setConfig({ testTimeout: 30_000 });

const FAKE = resolve('test/runner/fake-claude.mjs');
const HOOK = resolve('hook/permission-request.mjs');
const SAFE_REMOVE = resolve('test/runner/fake-safe-remove.mjs');

let root: string;
let repo: string;
let state: string;
let store: Store;
let runner: Runner;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-delivery-'));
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
});

afterEach(() => {
  runner?.stop();
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function start(build: object[]): Promise<void> {
  store = new Store(join(root, 'jobs.sqlite'));
  const script = {
    understand: [{ write: { '.work-loop/brief.md': 'Visible change: no', '.work-loop/done-when.md': 'five parts exist.\n' } }],
    build,
    review: [{ write: { '.work-loop/findings.md': 'Open findings: 0\n' } }],
  };
  runner = new Runner({
    store,
    dataDir: join(root, 'data'),
    claude: { file: process.execPath, args: [FAKE] },
    hookScript: HOOK,
    safeRemove: SAFE_REMOVE,
    approvalTimeoutMs: 60_000,
    env: { ...process.env, FAKE_STATE: state, FAKE_SCRIPT: JSON.stringify(script) },
  });
  await runner.start();
  await runner.add({ id: 'job-1', request: 'Build the five parts', kind: 'build', repoPath: repo });
}
const job = (): Job => store.getJob('job-1') as Job;
async function until(what: string, ok: () => boolean): Promise<void> {
  const end = Date.now() + 20_000;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}. Job: ${JSON.stringify(job())}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const ONE_OF_FIVE = [
  '1. Part 1 | met | part1.txt',
  '2. Part 2 | not met | stopped at the boundary the brief allowed',
  '3. Part 3 | not met | not built',
  '4. Part 4 | not met | not built',
  '5. Part 5 | not met | not built',
  'Stopped at: the end of part 1',
].join('\n');

describe('delivery accounting in the runner', () => {
  it('a one-of-five-parts build reaches the PR as Partial, with the unmet items, waiting on Nick', async () => {
    await start([{ write: { 'part1.txt': 'one', '.work-loop/delivery.md': ONE_OF_FIVE } }]);
    await until('the PR gate', () => job().waiting?.kind === 'open-pr');
    const d = job().delivery;
    expect(d?.items.map((i) => i.status)).toEqual(['met', 'not-met', 'not-met', 'not-met', 'not-met']);
    expect(d?.stoppedAt).toBe('the end of part 1');
    // Four unmet items, and the stop statement carried in the same list.
    expect(unmetOf(d!)).toHaveLength(5);
    // Part 1 names a file the diff has: verified.
    expect(unverifiedOf(d!)).toEqual([]);
    expect(waitsOnYou(job())).toBe(true);
    expect(job().stopped).toBeNull();
  });

  it('a build that ends without the Done-when report is stopped with that reason, and never reaches review', async () => {
    await start([{ write: { 'part1.txt': 'one' }, noDelivery: true }]);
    await until('the stop', () => job().stopped !== null);
    expect(job().stopped?.reason).toContain('build ended without delivery.md');
    expect(job().stage).not.toBe('pr');
    expect(job().delivery ?? null).toBeNull();
  });

  it('a report that says met for a file the diff does not have is shown as unverified', async () => {
    await start([{ write: { 'part1.txt': 'one', '.work-loop/delivery.md': '1. Part 1 | met | part1.txt\n2. Part 2 | met | part2.test.ts\nStopped at: none\n' } }]);
    await until('the PR gate', () => job().waiting?.kind === 'open-pr');
    const d = job().delivery!;
    expect(unmetOf(d)).toEqual([]);
    expect(unverifiedOf(d)).toHaveLength(1);
    expect(unverifiedOf(d)[0]).toContain('Part 2');
  });

  it('a fully met build behaves as before: not Partial, nothing extra waits on Nick', async () => {
    await start([{ write: { 'part1.txt': 'one' } }]);
    await until('the PR gate', () => job().waiting?.kind === 'open-pr');
    const d = job().delivery!;
    expect(d.items.every((i) => i.status === 'met')).toBe(true);
    expect(unmetOf(d)).toEqual([]);
    expect(job().waiting?.kind).toBe('open-pr');
  });
});
