// MR6 through the real Runner: a two-repo job (saved with its extras by hand: nothing starts one through the app until MR10) is
// told its folders and bases, plans even for a change nobody sees, is reviewed from its review copies with the contract check
// required, and is sent back to fix for the repo at fault only. Real git (a bare origin per repo) and the fake `claude`.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Job, createJob } from '../../src/core/job.js';
import { Runner } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';
import { execFileSync } from '../helpers/proc.mjs';

vi.setConfig({ testTimeout: 90_000 });

const FAKE = resolve('test/runner/fake-claude.mjs');
const HOOK = resolve('hook/permission-request.mjs');
const SAFE_REMOVE = resolve('test/runner/fake-safe-remove.mjs');
const AT = '2026-12-23T09:00:00.000Z';

let root: string;
let alpha: string;
let beta: string;
let store: Store;
let runner: Runner | null;

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd }).toString().trim();

function scratchRepo(name: string): string {
  const path = join(root, name);
  mkdirSync(path);
  git(path, 'init', '-q', '-b', 'main');
  git(path, 'config', 'user.email', 'test@example.invalid');
  git(path, 'config', 'user.name', 'Test');
  git(path, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(path, 'README.md'), `${name}\n`);
  git(path, 'add', '.');
  git(path, 'commit', '-q', '-m', 'start');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(root, `${name}.git`)]);
  git(path, 'remote', 'add', 'origin', join(root, `${name}.git`));
  git(path, 'push', '-q', 'origin', 'main');
  return path;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-method-multi-'));
  alpha = scratchRepo('alpha');
  beta = scratchRepo('beta');
  mkdirSync(join(root, 'data'), { recursive: true });
  mkdirSync(join(root, 'fake'));
  writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [alpha]: { name: 'alpha', commands: { test: 'npm test' } }, [beta]: { name: 'beta' } }));
  runner = null;
});
afterEach(() => {
  runner?.stop();
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const brief = (repos: string): string => `Title: Change the contract\nSummary: both sides\nOutcome: change\nWhy: small\n\n${repos}\n\nVisible change: no\n`;
const GOOD_REPOS = '## Repos\n\n- alpha (primary): serves it\n- beta (extra, after: alpha): renders it';

interface Logged {
  step: string;
  prompt: string;
  cwd: string;
}
const runs = (): Logged[] => {
  const file = join(root, 'fake', 'runs.log');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Logged) : [];
};

/** Saves a queued two-repo job and runs it, approving its plan, until `until` holds of it (or of the runs logged). */
async function run(script: object, until: (job: Job) => boolean): Promise<Job> {
  store = new Store(join(root, 'jobs.sqlite'));
  const single = createJob({ id: 'job-m1', request: 'Change the contract\n\nDone when: both sides agree.', kind: 'build', repoPath: alpha, baseBranch: 'main' }, AT);
  store.saveJob({ ...single, extras: [{ name: 'beta', repoPath: beta, baseBranch: 'main', prRemote: 'origin', after: 'alpha' }] });
  runner = new Runner({
    store,
    dataDir: join(root, 'data'),
    claude: { file: process.execPath, args: [FAKE] },
    hookScript: HOOK,
    safeRemove: SAFE_REMOVE,
    approvalTimeoutMs: 60_000,
    env: { ...process.env, FAKE_STATE: join(root, 'fake'), FAKE_SCRIPT: JSON.stringify(script) },
  });
  await runner.start();
  const end = Date.now() + 60_000;
  for (;;) {
    const job = store.getJob('job-m1') as Job;
    if (job.waiting?.kind === 'approve-plan') runner.dispatch('job-m1', { type: 'PlanApproved' });
    if (until(job)) return job;
    if (Date.now() > end) throw new Error(`timed out: ${JSON.stringify(job)} ${JSON.stringify(runs().map((r) => r.step))}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const contract = (repo: 'alpha' | 'beta' | null): string =>
  repo === null
    ? '## Contract check\n- the plan field: alpha a.ts:1 (changes it); beta b.ts:3 (uses it): ok\n'
    : `## 1. beta renders the wrong field (open)\nRepo: ${repo}\nWhere: src/b.ts:3\nWhy: it fails\nTest: test/b.test.ts\n\n## Contract check\n- the plan field: alpha a.ts:1 (changes it); beta b.ts:3 (uses it): mismatch, finding 1\n`;
const findings = (body: string, open: number): string => `# Findings\n\n${body}\nTests: \`npm test\` 3 passed\nOpen findings: ${open}\n`;
const baseOf = (repo: string): string => git(repo, 'rev-parse', 'HEAD');

describe('understand and plan for a two-repo job', () => {
  it('stops a ## Repos that names an unknown repo, naming it, and runs nothing after', async () => {
    const job = await run({ understand: [{ write: { '.work-loop/brief.md': brief('## Repos\n\n- alpha (primary)\n- gamma (extra, after: alpha)'), '.work-loop/done-when.md': '1. x\n' } }] }, (j) => j.stopped !== null);
    expect(JSON.stringify(job.stopped)).toContain('names \\"gamma\\", which is not a repo ARIADNE knows (it knows: alpha, beta)');
    expect(runs().map((r) => r.step)).toEqual(['understand']);
  });

  it('runs the plan step for a change nobody sees, with the folders, bases and command forms in both prompts', async () => {
    const job = await run(
      { understand: [{ write: { '.work-loop/brief.md': brief(GOOD_REPOS), '.work-loop/done-when.md': '1. x\n' } }], plan: [{ write: { '.work-loop/plan.md': '# Plan\n\n## Order\n\n- alpha, then beta\n' } }] },
      (j) => j.step === 'build' || j.stage === 'building',
    );
    expect(job.visibleChange).toBe(false);
    const steps = runs().map((r) => r.step);
    expect(steps.slice(0, 2)).toEqual(['understand', 'plan']);
    for (const r of runs().slice(0, 2)) {
      expect(r.prompt).toContain('This job changes 2 repos as one piece of work: alpha (primary), beta.');
      expect(r.prompt).toMatch(/- alpha: .*job-m1[\\/]alpha; base commit /);
      expect(r.prompt).toContain(`base commit ${baseOf(alpha)}`);
      expect(r.prompt).toContain(`base commit ${baseOf(beta)}`);
      expect(r.prompt).toContain('alpha, then beta.');
      expect(r.prompt).toContain('beta has no commands set');
      expect(r.cwd).toMatch(/job-m1$/);
    }
  });
});

describe('a two-repo job in review', () => {
  const upTo = { understand: [{ write: { '.work-loop/brief.md': brief(GOOD_REPOS), '.work-loop/done-when.md': '1. x\n' } }], plan: [{ write: { '.work-loop/plan.md': '# Plan\n' } }], build: [{ write: { 'alpha/src/a.ts': 'a\n', 'beta/src/b.ts': 'b\n' } }] };

  it('is told both review folders and both diff bases, and a clean contract check lets it through to the PR', async () => {
    const job = await run({ ...upTo, review: [{ write: { '.work-loop/findings.md': findings(contract(null), 0) } }] }, (j) => j.waiting?.kind === 'open-pr' || j.stopped !== null);
    expect(job.stopped).toBeNull();
    expect(job.waiting).toMatchObject({ kind: 'open-pr' });
    const review = runs().find((r) => r.step === 'review');
    expect(review?.cwd).toMatch(/job-m1-review$/);
    expect(review?.prompt).toMatch(/- alpha: .*job-m1-review[\\/]alpha; diff base /);
    expect(review?.prompt).toMatch(/- beta: .*job-m1-review[\\/]beta; diff base /);
    expect(review?.prompt).toContain(`diff base ${baseOf(alpha)}`);
    expect(review?.prompt).toContain(`diff base ${baseOf(beta)}`);
    expect(review?.prompt).toContain('The contract check is required');
    expect(review?.prompt).toContain('Tests: <repo>: not run (no test command)');
  });

  it('stops a review that wrote no contract check, naming it', async () => {
    const job = await run({ ...upTo, review: [{ write: { '.work-loop/findings.md': findings('', 0) } }] }, (j) => j.stopped !== null);
    expect(JSON.stringify(job.stopped)).toContain('review: findings.md has no \\"## Contract check\\" section');
  });

  it('turns a contract mismatch into a finding for the repo at fault, and sends the builder back for that repo only', async () => {
    const job = await run({ ...upTo, review: [{ write: { '.work-loop/findings.md': findings(contract('beta'), 1) } }] }, () => runs().some((r) => r.step === 'fix'));
    expect(job.stopped).toBeNull();
    const fix = runs().find((r) => r.step === 'fix');
    expect(fix?.cwd).toMatch(/job-m1$/);
    expect(fix?.prompt).toContain('The open findings are for beta: change only that repo, run its commands, and leave the others as they are.');
    expect(fix?.prompt).toMatch(/git -C [^`]*job-m1[\\/]alpha diff /);
    expect(fix?.prompt).toMatch(/git -C [^`]*job-m1[\\/]beta diff /);
  });
});
