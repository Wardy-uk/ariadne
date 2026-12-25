// MR9 through the real Runner: Jira once for a three-repo ticket job (saved with its extras by hand: nothing starts one through the app until
// MR10). gh, git and twg are faked (their answers only). The runner's own twg calls are recorded, so what is read and what is WRITTEN to Jira
// is checked: reads only, until Nick approves a card.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Job, type PrMerge, createJob } from '../../src/core/job.js';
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
const READY: PrMerge = { state: 'mergeable', files: [], at: AT, pr: 'open', checks: { total: 1, passed: 1, pending: [], failed: [] } };
const RECIPE = { deployedSha: { command: 'git rev-parse HEAD' }, steps: [{ name: 'record', type: 'run', command: 'node record.cjs <sha>' }] };

let root: string;
let paths: Record<RepoName, string>;
let stores: Store[];
let runners: Runner[];
/** Every twg call, without the output flags: ['jira', 'workitem', 'get', 'ND-7', ...]. */
let twg: string[][];
let events: string[];
/** How many twg calls had been made as each merge and deploy ran: the ticket must not be touched before the last repo is done. */
let twgAtStep: number[];
let world: { merged: Set<RepoName>; refuse: Partial<Record<RepoName, string>>; ndStatus: string };

const repoOf = (cwd: string | undefined): RepoName | null => NAMES.find((n) => cwd !== undefined && basename(cwd) === n) ?? null;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-jira-multi-'));
  paths = { alpha: join(root, 'alpha'), beta: join(root, 'beta'), gamma: join(root, 'gamma') };
  for (const n of NAMES) mkdirSync(join(root, 'wt', n), { recursive: true });
  for (const n of NAMES) mkdirSync(paths[n]);
  stores = [];
  runners = [];
  twg = [];
  events = [];
  twgAtStep = [];
  world = { merged: new Set(), refuse: {}, ndStatus: 'In Progress' };
});

afterEach(() => {
  for (const r of runners) r.stop();
  for (const s of stores) s.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const json = (data: unknown) => ({ code: 0, stdout: JSON.stringify(data), stderr: '' });

const fakeExec: Exec = async (file, args, opts) => {
  const here = repoOf(opts?.cwd);
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
  if (file === 'twg') {
    twg.push(args.filter((a) => a !== '-o' && a !== 'json' && a !== '--output-summary' && a !== 'none'));
    if (args[0] === 'user') return json({ data: { accountId: 'acc-me', name: 'Pilot' } });
    if (args[0] === 'jira' && args[2] === 'get') {
      return json({ data: [{ key: 'ND-7', summary: 'Contract', status: { name: world.ndStatus }, assignee: { accountId: 'acc-me' }, issuelinks: [{ inwardIssue: { key: 'NT-5' } }] }] });
    }
    return { code: 1, stdout: '', stderr: `twg ${args.join(' ')} is not faked: a Jira write must not happen here` };
  }
  if (file === 'git') {
    if (args[0] === 'remote' && args[1] === 'get-url' && here !== null) return ok(`https://github.com/example/${here}.git\n`);
    if (args[0] === 'merge-base' && args[1] === '--is-ancestor') return ok();
    if (args[0] === 'merge-tree') return ok(`${'e'.repeat(40)}\n`);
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
        twgAtStep.push(twg.length);
      }
      return ok();
    }
    if (args[1] === 'view' && args.includes('state,mergeCommit')) {
      return ok(JSON.stringify(repo !== null && world.merged.has(repo) ? { state: 'MERGED', mergeCommit: { oid: SHA[repo] } } : { state: 'OPEN', mergeCommit: null }));
    }
    if (args[1] === 'view') return ok(JSON.stringify({ state: repo !== null && world.merged.has(repo) ? 'MERGED' : 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }));
    if (args[1] === 'checks') return ok(JSON.stringify([{ name: 'test', bucket: 'pass' }]));
    return ok('[]');
  }
  if ((file === 'cmd.exe' || file === 'sh') && here !== null) {
    const command = args[args.length - 1] ?? '';
    if (command.includes('record')) {
      events.push(`deploy:${here}`);
      twgAtStep.push(twg.length);
      return ok();
    }
    return ok(`${LIVE}\n`);
  }
  return { code: 1, stdout: '', stderr: `${file} is not faked here` };
};

function repoSettings(): void {
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify(Object.fromEntries(NAMES.map((n) => [paths[n], { name: n, deployAfterMerge: 'auto', deploy: RECIPE }]))));
}

/** job-1, a ticket job on ND-7 across alpha, beta (after alpha) and gamma (after beta), at its open PRs unless `waiting` says it is at the PR gate. */
function seed(over: Partial<Job> = {}): void {
  const s = new Store(join(root, 'jobs.sqlite'));
  const extra = (name: RepoName, after: string): ExtraRepo => ({
    name,
    repoPath: paths[name],
    baseBranch: 'main',
    prRemote: 'origin',
    after,
    pr: { ...emptyRepoPr(), url: PR[name], state: 'open', merge: READY, openedAt: AT },
  });
  s.saveJob({
    ...createJob({ id: 'job-1', request: 'Read ND-7 and change the contract', kind: 'ticket', ticketKey: 'ND-7', repoPath: paths.alpha, baseBranch: 'main' }, AT),
    stage: 'pr',
    prUrl: PR.alpha,
    prOpenedAt: AT,
    prMerge: READY,
    extras: [extra('beta', 'alpha'), extra('gamma', 'beta')],
    ...over,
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
const writeCalls = (): string[][] => twg.filter((c) => !(c[0] === 'user' || (c[0] === 'jira' && c[2] === 'get')));
const states = (): [string, string][] => job().jiraWrites.map((w) => [w.id, w.state]);

async function until(what: string, ok: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}. Events: ${events.join(', ')}. Job: ${JSON.stringify(job())}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const FOUND: Job['waiting'] = {
  kind: 'pr-found',
  prUrl: PR.alpha,
  branchPushed: true,
  repos: [
    { repo: 'beta', prUrl: PR.beta, branchPushed: true },
    { repo: 'gamma', prUrl: PR.gamma, branchPushed: true },
  ],
};

describe('the PR moment through the runner', () => {
  it('drafts ONE card for the whole job: the transition to To Peer Review, its comment naming all three PRs in merge order; nothing is written', async () => {
    repoSettings();
    // The PRs are found already open (check-pr), so the job carries on with them: the pr moment is proposed once.
    seed({ waiting: FOUND, prUrl: null, prOpenedAt: null, prMerge: null });
    // The extras keep their PR links (seed), the primary's link comes from the wait.
    const runner = await start();
    expect(runner.dispatch('job-1', { type: 'PrFoundDecision', choice: 'carry-on' })).toBeNull();
    await until('the pr writes to be drafted', () => states().some(([id]) => id === 'pr-1'));
    expect(states()).toEqual([['pr-1', 'proposed']]);
    const w = job().jiraWrites[0];
    expect(w).toMatchObject({ ticket: 'ND-7', kind: 'transition', value: 'To Peer Review' });
    expect(w?.comment).toBe(`PRs for review, in merge order:\n1. ${PR.alpha}\n2. ${PR.beta}\n3. ${PR.gamma}`);
    // Reading the ticket is all twg did: nothing is written until Nick approves the card.
    expect(writeCalls()).toEqual([]);
    expect(twg.filter((c) => c[2] === 'get')).toHaveLength(1);
  });
});

describe('the merged moment through the runner', () => {
  it('nothing is read or drafted after the first or second merge; after the third merge and deploy ONE merged set names all three PRs; no write without approval', async () => {
    repoSettings();
    seed();
    const runner = await start();
    expect(await runner.mergeAll('job-1')).toBeNull();
    await until('the job to be Done and its writes drafted', () => job().stage === 'done' && job().jiraWrites.some((x) => x.id.startsWith('merged-')));
    expect(events).toEqual(['merge:alpha', 'deploy:alpha', 'merge:beta', 'deploy:beta', 'merge:gamma', 'deploy:gamma']);
    // As each of the six steps ran (the first and second merge included, and the third merge's own deploy) the ticket had not been read or written.
    expect(twgAtStep).toEqual([0, 0, 0, 0, 0, 0]);
    expect(states()).toEqual([['merged-1', 'proposed'], ['merged-2', 'proposed'], ['merged-3', 'proposed']]);
    const [note, labs, done] = job().jiraWrites;
    expect(note).toMatchObject({ ticket: 'NT-5', kind: 'internal-note' });
    expect(note?.value).toContain(`(3 PRs, in merge order: ${PR.alpha}, ${PR.beta}, ${PR.gamma})`);
    expect(labs).toMatchObject({ ticket: 'NT-5', kind: 'labs' });
    expect(done).toMatchObject({ ticket: 'ND-7', kind: 'transition', value: 'Done' });
    // One set: a single transition and a single note for the one linked NT, whatever the repo count. Reads only so far.
    expect(job().jiraWrites.filter((x) => x.kind === 'transition')).toHaveLength(1);
    expect(writeCalls()).toEqual([]);

    // Approval is a card each time: the first approval makes the first write, and only it.
    expect(runner.dispatch('job-1', { type: 'JiraWriteApproved', id: 'merged-2' })).toMatch(/approve .* first/);
    expect(writeCalls()).toEqual([]);
  });

  it('a chain that stops at beta writes and reads nothing in Jira: the ticket is where it was', async () => {
    repoSettings();
    seed();
    world.refuse.beta = 'base branch policy prohibits the merge';
    const runner = await start();
    expect(await runner.mergeAll('job-1')).toBeNull();
    await until('the chain to stop', () => job().chain?.stopped != null);
    await new Promise((r) => setTimeout(r, 200));
    expect(events).toEqual(['merge:alpha', 'deploy:alpha']);
    expect(job().stage).toBe('pr');
    expect(job().jiraWrites).toEqual([]);
    expect(twg).toEqual([]);

    // Fixed and retried: only now, after the last deploy, is the ticket read and the merged set drafted.
    delete world.refuse.beta;
    expect(await runner.mergeAll('job-1')).toBeNull();
    await until('the job to be Done and its writes drafted', () => job().stage === 'done' && job().jiraWrites.some((x) => x.id.startsWith('merged-')));
    expect(twg.filter((c) => c[2] === 'get')).toHaveLength(1);
    expect(writeCalls()).toEqual([]);
  });

  it.each([
    ['running', false],
    ['merged', true],
  ] as const)("D36's parts logic is untouched: a multi-repo job is one part; with another part %s the merged set is drafted: %s", async (state, drafted) => {
    repoSettings();
    seed();
    const runner = await start({ ticketParts: () => [{ plannedId: 'D9', jobId: 'job-9', state }] });
    expect(await runner.mergeAll('job-1')).toBeNull();
    await until('the job to be Done and its Jira read to settle', () => job().stage === 'done' && !job().jiraWrites.some((x) => x.id === 'read-merged'));
    // Another part not yet merged: nothing to write, the ticket is not done yet. Merged: the one set, as for a ticket that isn't split.
    expect(job().jiraWrites.some((x) => x.id.startsWith('merged-'))).toBe(drafted);
    expect(writeCalls()).toEqual([]);
  });
});

describe('a single-repo job is unchanged', () => {
  const PR1 = 'https://github.com/example/solo/pull/7';
  const solo: Exec = async (file, args, opts) => {
    const last = args[args.length - 1];
    if (file === 'gh' && last === PR1) {
      if (args[1] === 'view' && args.includes('state,mergeCommit')) return { code: 0, stdout: JSON.stringify({ state: 'MERGED', mergeCommit: { oid: SHA.alpha } }), stderr: '' };
      if (args[1] === 'view') return { code: 0, stdout: JSON.stringify({ state: 'MERGED', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }), stderr: '' };
    }
    return fakeExec(file, args, opts);
  };

  it('a merged ticket job drafts the merged set with its ONE link in the old words', async () => {
    repoSettings();
    const s = new Store(join(root, 'jobs.sqlite'));
    s.saveJob({ ...createJob({ id: 'job-1', request: 'Read ND-7 and fix it', kind: 'ticket', ticketKey: 'ND-7', repoPath: paths.alpha, baseBranch: 'main' }, AT), stage: 'pr', prUrl: PR1, prOpenedAt: AT, prMerge: READY });
    s.saveWorkspace({ jobId: 'job-1', worktree: join(root, 'wt', 'alpha'), branch: 'work-loop/job-1', baseBranch: 'main', baseCommit: 'abc' });
    s.close();
    const runner = await start({ exec: solo });
    expect(await runner.markMerged('job-1')).toBeNull();
    await until('the merged writes to be drafted', () => job().jiraWrites.some((x) => x.id === 'merged-1'));
    expect(job().jiraWrites[0]?.value).toContain(`merged by Pilot under ND-7: ${PR1}. It reaches customers`);
    expect(job().jiraWrites.map((w) => w.kind)).toEqual(['internal-note', 'labs', 'transition']);
    expect(writeCalls()).toEqual([]);
    expect('extras' in job()).toBe(false);
    expect('chain' in job()).toBe(false);
  });
});
