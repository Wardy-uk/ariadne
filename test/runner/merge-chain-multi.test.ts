// MR8 through the real Runner: Merge all on a three-repo job (saved with its extras by hand: nothing starts one through the app until MR10).
// gh is faked (its answers only), and so is the shell that runs each repo's deploy recipe, so the order of every merge and deploy is recorded
// in one list. A single-repo job's Merge, Merge when checks pass, It is merged and deploy plan are pinned at the end.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Job, type PrMerge, createJob, waitsOnYou } from '../../src/core/job.js';
import { type ExtraRepo, emptyRepoPr } from '../../src/core/multirepo.js';
import type { Exec } from '../../src/runner/exec.js';
import { Runner, type RunnerOptions } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';

vi.setConfig({ testTimeout: 30_000 });

const AT = '2026-12-24T09:00:00.000Z';
const NAMES = ['alpha', 'beta', 'gamma'] as const;
type RepoName = (typeof NAMES)[number];
const PR: Record<RepoName, string> = {
  alpha: 'https://github.com/example/alpha/pull/11',
  beta: 'https://github.com/example/beta/pull/12',
  gamma: 'https://github.com/example/gamma/pull/13',
};
const SHA: Record<RepoName, string> = { alpha: 'a'.repeat(40), beta: 'b'.repeat(40), gamma: 'c'.repeat(40) };
const LIVE = 'd'.repeat(40);
const TFS_GAMMA = 'https://tfs.example.test/DefaultCollection/proj/_git/gamma/pullrequest/13';

let root: string;
let paths: Record<RepoName, string>;
let stores: Store[];
let runners: Runner[];
/** Every program the runner ran, as [file, ...args]. */
let calls: string[][];
/** What happened in what order: `merge:<repo>`, `deploy:<repo>`. */
let events: string[];
/** The job's stage as each merge ran: the job must still be at its PRs until the last repo is done. */
let stagesAtMerge: string[];

/** What the fake gh and the fake shell do, changed by a test as it goes. */
let world: {
  merged: Set<RepoName>;
  /** gh pr merge refuses this repo, with this reason. */
  refuse: Partial<Record<RepoName, string>>;
  /** The repo's PR as GitHub reads it. */
  view: Partial<Record<RepoName, { mergeable: string; mergeStateStatus: string }>>;
  /** The repo's deploy step fails. */
  deployFails: Set<RepoName>;
  /** The URL git says gamma's origin has (TFS for the squash test). */
  gammaRemote: string;
  /** `git merge-base --is-ancestor` in gamma: 1 is "the branch isn't in the trunk" (a squash merge). */
  gammaAncestor: number;
};

const repoOf = (cwd: string | undefined): RepoName | null => NAMES.find((n) => cwd !== undefined && basename(cwd) === n) ?? null;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-chain-'));
  paths = { alpha: join(root, 'alpha'), beta: join(root, 'beta'), gamma: join(root, 'gamma') };
  for (const n of NAMES) mkdirSync(join(root, 'wt', n), { recursive: true });
  for (const n of NAMES) mkdirSync(paths[n]);
  stores = [];
  runners = [];
  calls = [];
  events = [];
  stagesAtMerge = [];
  world = { merged: new Set(), refuse: {}, view: {}, deployFails: new Set(), gammaRemote: 'https://github.com/example/gamma.git', gammaAncestor: 0 };
});

afterEach(() => {
  for (const r of runners) r.stop();
  for (const s of stores) s.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const fakeExec: Exec = async (file, args, opts) => {
  calls.push([file, ...args]);
  const cwd = opts?.cwd;
  const here = repoOf(cwd);
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
  if (file === 'git') {
    if (args[0] === 'remote' && args[1] === 'get-url' && here !== null) return ok(`${here === 'gamma' ? world.gammaRemote : `https://github.com/example/${here}.git`}\n`);
    if (args[0] === 'merge-base' && args[1] === '--is-ancestor') return { code: here === 'gamma' ? world.gammaAncestor : 0, stdout: '', stderr: '' };
    // A conflict GitHub reports is one git finds too: beta's merge with its trunk touches src/x.ts.
    if (args[0] === 'merge-tree' && here !== 'beta') return ok(`${'e'.repeat(40)}\n`);
    if (args[0] === 'merge-tree') return { code: 1, stdout: `${'e'.repeat(40)}\nsrc/x.ts\n\nCONFLICT (content): Merge conflict in src/x.ts\n`, stderr: '' };
    if (args[0] === 'rev-parse') return ok(`${here === null ? LIVE : SHA[here]}\n`);
    return ok('');
  }
  if (file === 'gh') {
    const repo = NAMES.find((n) => args.includes(PR[n])) ?? null;
    if (args[0] === 'pr' && args[1] === 'merge') {
      if (repo !== null && world.refuse[repo] !== undefined) return { code: 1, stdout: '', stderr: world.refuse[repo] as string };
      if (repo !== null) {
        world.merged.add(repo);
        events.push(`merge:${repo}`);
        stagesAtMerge.push((stores[stores.length - 1]?.getJob('job-1') as Job).stage);
      }
      return ok();
    }
    if (args[1] === 'view' && args.includes('state,mergeCommit')) {
      return ok(JSON.stringify(repo !== null && world.merged.has(repo) ? { state: 'MERGED', mergeCommit: { oid: SHA[repo] } } : { state: 'OPEN', mergeCommit: null }));
    }
    if (args[1] === 'view') {
      const v = (repo !== null ? world.view[repo] : undefined) ?? { mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' };
      return ok(JSON.stringify({ state: repo !== null && world.merged.has(repo) ? 'MERGED' : 'OPEN', isDraft: false, ...v }));
    }
    if (args[1] === 'checks') return ok(JSON.stringify([{ name: 'test', bucket: 'pass' }]));
    return ok('[]');
  }
  // The shell a deploy recipe's commands go through: the live commit, then the one `record` step of the repo it runs in.
  if ((file === 'cmd.exe' || file === 'sh') && here !== null) {
    const command = args[args.length - 1] ?? '';
    if (command.includes('record')) {
      events.push(`deploy:${here}`);
      return world.deployFails.has(here) ? { code: 1, stdout: '', stderr: `${here}: the deploy step failed` } : ok();
    }
    return ok(`${LIVE}\n`);
  }
  return { code: 1, stdout: '', stderr: `${file} is not faked here` };
};

const RECIPE = { deployedSha: { command: 'git rev-parse HEAD' }, steps: [{ name: 'record', type: 'run', command: 'node record.cjs <sha>' }] };

function repoSettings(over: Partial<Record<RepoName, object>> = {}): void {
  mkdirSync(join(root, 'data'), { recursive: true });
  const entry = (n: RepoName): object => ({ name: n, deployAfterMerge: 'auto', deploy: RECIPE, ...(over[n] ?? {}) });
  writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify(Object.fromEntries(NAMES.map((n) => [paths[n], entry(n)]))));
}

const READY: PrMerge = { state: 'mergeable', files: [], at: AT, pr: 'open', checks: { total: 1, passed: 1, pending: [], failed: [] } };

/** job-1 across alpha, beta (after alpha) and gamma (after beta), at its open PRs, last read as mergeable, saved before the runner starts. */
function seed(over: { gammaUrl?: string } = {}): void {
  const s = new Store(join(root, 'jobs.sqlite'));
  const extra = (name: RepoName, after: string, url: string): ExtraRepo => ({
    name,
    repoPath: paths[name],
    baseBranch: 'main',
    prRemote: 'origin',
    after,
    pr: { ...emptyRepoPr(), url, state: 'open', merge: READY, openedAt: AT },
  });
  s.saveJob({
    ...createJob({ id: 'job-1', request: 'Change the contract\n\nDone when: all three agree.', kind: 'build', repoPath: paths.alpha, baseBranch: 'main' }, AT),
    stage: 'pr',
    prUrl: PR.alpha,
    prOpenedAt: AT,
    prMerge: READY,
    extras: [extra('beta', 'alpha', PR.beta), extra('gamma', 'beta', over.gammaUrl ?? PR.gamma)],
  });
  s.saveWorkspace({ jobId: 'job-1', worktree: join(root, 'wt', 'alpha'), branch: 'work-loop/job-1', baseBranch: 'main', baseCommit: 'abc' });
  for (const [i, n] of (['beta', 'gamma'] as const).entries()) {
    s.saveWorkspace({ jobId: 'job-1', worktree: join(root, 'wt', n), branch: 'work-loop/job-1', baseBranch: 'main', baseCommit: 'abc', repo: n, repoPath: paths[n], position: i + 1, state: 'ready' });
  }
  s.close();
}

async function start(extra: Partial<RunnerOptions> = {}): Promise<Runner> {
  const store = new Store(join(root, 'jobs.sqlite'));
  stores.push(store);
  const runner = new Runner({
    store,
    dataDir: join(root, 'data'),
    claude: { file: process.execPath, args: [resolve('test/runner/fake-claude.mjs')] },
    hookScript: resolve('hook/permission-request.mjs'),
    safeRemove: resolve('test/runner/fake-safe-remove.mjs'),
    approvalTimeoutMs: 60_000,
    exec: fakeExec,
    mergeShaRetryMs: 10,
    ...extra,
  });
  runners.push(runner);
  await runner.start();
  return runner;
}

const job = (): Job => (stores[stores.length - 1] as Store).getJob('job-1') as Job;
const slotOf = (n: RepoName) => (n === 'alpha' ? job() : job().extras?.find((x) => x.name === n)?.pr);
const mergeCalls = (): string[][] => calls.filter((c) => c[0] === 'gh' && c[2] === 'merge');

async function until(what: string, ok: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}. Events: ${events.join(', ')}. Job: ${JSON.stringify(job())}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('Merge all through the runner', () => {
  it('merges three PRs in the declared order, each deploy finishing before the next merge, and the job is Done only after the last', async () => {
    repoSettings();
    seed();
    const runner = await start();
    const question = runner.mergeQuestion('job-1');
    expect(question).toContain('Merge 3 PRs in this order: alpha');
    expect(question).toMatch(/alpha \(PR #11 into main, then deploy alpha\), then beta \(PR #12 into main, then deploy beta\), then gamma \(PR #13 into main, then deploy gamma\)\?/);
    expect(question).toContain('Merging N PRs is not atomic');

    expect(await runner.mergeAll('job-1')).toBeNull();
    await until('the job to be Done', () => job().stage === 'done');
    expect(events).toEqual(['merge:alpha', 'deploy:alpha', 'merge:beta', 'deploy:beta', 'merge:gamma', 'deploy:gamma']);
    // The job stayed at its PRs through every merge and deploy; it is Done once, at the end, with every deploy done.
    expect(stagesAtMerge).toEqual(['pr', 'pr', 'pr']);
    expect(job()).toMatchObject({ stage: 'done', closed: null });
    expect(job().deploy).toMatchObject({ state: 'done', sha: SHA.alpha, repo: 'alpha' });
    expect(job().extras?.map((x) => [x.name, x.pr?.state, x.pr?.deploy?.state, x.pr?.deploy?.sha])).toEqual([
      ['beta', 'merged', 'done', SHA.beta],
      ['gamma', 'merged', 'done', SHA.gamma],
    ]);
    expect(waitsOnYou(job())).toBe(false);
    // Each merge is gh's plain merge of that PR, once: nothing else, and nothing ever undone.
    expect(mergeCalls()).toEqual(NAMES.map((n) => ['gh', 'pr', 'merge', '--merge', '--', PR[n]]));
    expect(calls.some((c) => c.includes('revert') || c.includes('reset') || c.includes('--force'))).toBe(false);
  });

  it('B refused: C is not merged, A stays merged, and the card says so with B’s reason; Retry merges B and C and nothing is merged twice', async () => {
    repoSettings();
    seed();
    world.refuse.beta = 'base branch policy prohibits the merge';
    const runner = await start();
    expect(await runner.mergeAll('job-1')).toBeNull();
    await until('the chain to stop', () => job().chain?.stopped != null);
    expect(events).toEqual(['merge:alpha', 'deploy:alpha']);
    expect(mergeCalls().map((c) => c[c.length - 1])).toEqual([PR.alpha, PR.beta]);
    expect(job().chain?.stopped).toMatchObject({ repo: 'beta' });
    expect(job().chain?.stopped?.reason).toContain('base branch policy prohibits the merge');
    expect(job().stage).toBe('pr');
    expect(waitsOnYou(job())).toBe(true);
    expect(slotOf('gamma')).toMatchObject({ state: 'open', merging: null });
    expect(world.merged.has('gamma')).toBe(false);

    // Fix the cause, then Retry from beta: alpha is not merged or deployed again.
    delete world.refuse.beta;
    expect(await runner.mergeAll('job-1')).toBeNull();
    await until('the job to be Done', () => job().stage === 'done');
    expect(events).toEqual(['merge:alpha', 'deploy:alpha', 'merge:beta', 'deploy:beta', 'merge:gamma', 'deploy:gamma']);
    expect(mergeCalls().filter((c) => c[c.length - 1] === PR.alpha)).toHaveLength(1);
  });

  it('a failed deploy of A stops the chain before B: B is never merged, the card names A, and nothing is reverted', async () => {
    repoSettings();
    seed();
    world.deployFails.add('alpha');
    const runner = await start();
    expect(await runner.mergeAll('job-1')).toBeNull();
    await until('the chain to stop', () => job().chain?.stopped != null);
    expect(events).toEqual(['merge:alpha', 'deploy:alpha']);
    expect(job().chain?.stopped).toMatchObject({ repo: 'alpha' });
    expect(job().deploy).toMatchObject({ state: 'failed' });
    expect(mergeCalls().map((c) => c[c.length - 1])).toEqual([PR.alpha]);
    expect(job().stage).toBe('pr');
    expect(calls.some((c) => c.includes('revert') || c.includes('reset'))).toBe(false);

    // Fixed, Deploy now (the card's Yes) runs it again, and the chain carries on to B and C.
    world.deployFails.clear();
    expect(runner.dispatch('job-1', { type: 'DeployAnswered', choice: 'yes' })).toBeNull();
    await until('the chain to finish', () => job().stage === 'done');
    expect(events.filter((e) => e.startsWith('merge:'))).toEqual(['merge:alpha', 'merge:beta', 'merge:gamma']);
  });

  it('a PR that is not mergeable at the preflight refuses the whole action naming it, before anything merges', async () => {
    repoSettings();
    seed();
    world.view.beta = { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' };
    const runner = await start();
    const why = await runner.mergeAll('job-1');
    expect(why).toMatch(/^beta: /);
    expect(mergeCalls()).toEqual([]);
    expect(events).toEqual([]);
    expect(job()).toMatchObject({ stage: 'pr' });
    expect(job().chain ?? null).toBeNull();
    expect(world.merged.size).toBe(0);
  });

  it('Merge on a job across repos is Merge all (there is no single merge)', async () => {
    repoSettings();
    seed();
    const runner = await start();
    expect(await runner.mergeNow('job-1')).toBeNull();
    await until('the job to be Done', () => job().stage === 'done');
    expect(events.filter((e) => e.startsWith('merge:'))).toEqual(['merge:alpha', 'merge:beta', 'merge:gamma']);
  });

  it('a repo with deploy after merge off is merged and counts as settled; the chain does not wait on a deploy it will never run', async () => {
    repoSettings({ beta: { deployAfterMerge: 'off' } });
    seed();
    const runner = await start();
    expect(await runner.mergeAll('job-1')).toBeNull();
    await until('the job to be Done', () => job().stage === 'done');
    expect(events).toEqual(['merge:alpha', 'deploy:alpha', 'merge:beta', 'merge:gamma', 'deploy:gamma']);
  });

  it('a TFS repo is merged by the owner in TFS; a squash merge there stops the chain with its reason, and A and B stay merged and deployed', async () => {
    repoSettings();
    world.gammaRemote = 'https://tfs.example.test/DefaultCollection/proj/_git/gamma';
    world.gammaAncestor = 1;
    seed({ gammaUrl: TFS_GAMMA });
    const runner = await start();
    expect(await runner.mergeAll('job-1')).toBeNull();
    await until('alpha and beta deployed', () => events.includes('deploy:beta'));
    // The chain waits for the owner on gamma: ARIADNE can't merge a TFS PR, and nothing else has been merged.
    expect(job().stage).toBe('pr');
    expect(mergeCalls().map((c) => c[c.length - 1])).toEqual([PR.alpha, PR.beta]);

    // The owner merged it (squash) in TFS and says so: the trunk holds none of the branch's commits, so no merge commit can be read.
    expect(await runner.markMerged('job-1', 'gamma')).toBeNull();
    await until('the chain to stop', () => job().chain?.stopped != null);
    expect(job().chain?.stopped).toMatchObject({ repo: 'gamma' });
    expect(job().chain?.stopped?.reason).toContain('a squash merge can');
    expect(job().stage).toBe('pr');
    expect(events).toEqual(['merge:alpha', 'deploy:alpha', 'merge:beta', 'deploy:beta']);
  });
});

describe('a single-repo job is unchanged', () => {
  const PR1 = 'https://github.com/example/solo/pull/7';
  function seedSolo(): void {
    const s = new Store(join(root, 'jobs.sqlite'));
    s.saveJob({
      ...createJob({ id: 'job-1', request: 'Read ND-7 and fix it', kind: 'ticket', ticketKey: 'ND-7', repoPath: paths.alpha, baseBranch: 'main' }, AT),
      stage: 'pr',
      prUrl: PR1,
      prOpenedAt: AT,
      prMerge: READY,
    });
    s.saveWorkspace({ jobId: 'job-1', worktree: join(root, 'wt', 'alpha'), branch: 'work-loop/job-1', baseBranch: 'main', baseCommit: 'abc' });
    s.close();
  }
  /** The same fake with the solo PR on it. */
  const solo: Exec = async (file, args, opts) => {
    const last = args[args.length - 1];
    if (file === 'gh' && last === PR1) {
      calls.push([file, ...args]);
      if (args[1] === 'merge') {
        world.merged.add('alpha');
        events.push('merge:solo');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[1] === 'view' && args.includes('state,mergeCommit')) return { code: 0, stdout: JSON.stringify(world.merged.has('alpha') ? { state: 'MERGED', mergeCommit: { oid: SHA.alpha } } : { state: 'OPEN', mergeCommit: null }), stderr: '' };
      if (args[1] === 'view') return { code: 0, stdout: JSON.stringify({ state: world.merged.has('alpha') ? 'MERGED' : 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }), stderr: '' };
      if (args[1] === 'checks') return { code: 0, stdout: JSON.stringify([{ name: 'test', bucket: 'pass' }]), stderr: '' };
    }
    return fakeExec(file, args, opts);
  };

  it('Merge merges the one PR and the job goes to Done with its deploy card, as before; Merge all refuses; nothing of the chain appears', async () => {
    repoSettings({ alpha: { deployAfterMerge: 'card' } });
    seedSolo();
    const runner = await start({ exec: solo });
    expect(runner.mergeQuestion('job-1')).toBe('Merge PR #7 into main, then ask whether to deploy alpha?');
    expect(await runner.mergeAll('job-1')).toBe('only a job across repos merges all its PRs');
    expect(await runner.mergeNow('job-1')).toBeNull();
    expect(events).toEqual(['merge:solo']);
    expect(job()).toMatchObject({ stage: 'done', closed: null, merging: null });
    expect(job().deploy).toMatchObject({ state: 'asking', sha: SHA.alpha, repo: 'alpha' });
    expect('chain' in job()).toBe(false);
    expect('extras' in job()).toBe(false);
    expect(waitsOnYou(job())).toBe(true);
  });
});
