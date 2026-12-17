// The engine's ports, in-process against a scratch repo with the fake claude: the approver decides before a card but
// never over asking.ts's never-trust list, and the repo list is the host's, with repos.json still the default.

import { execFileSync } from '../helpers/proc.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Job, waitsOnYou } from '../../src/core/job.js';
import { type ApprovalAsk, type ApproverAnswer, type Engine, type EnginePorts, type WaitNotice, createEngine, engineAssets, hostRepos, waitNoticesOf } from '../../src/engine/index.js';
import { createJob } from '../../src/core/job.js';

vi.setConfig({ testTimeout: 30_000 });

const FAKE = resolve('test/runner/fake-claude.mjs');

let root: string;
let repo: string;
let data: string;
let state: string;
/** origin's main and live, live one commit past main. */
let mainCommit: string;
let liveCommit: string;
let engines: Engine[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ariadne-ports-'));
  repo = join(root, 'repo');
  data = join(root, 'data');
  state = join(root, 'fake');
  mkdirSync(repo);
  mkdirSync(state);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo }).toString().trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  writeFileSync(join(repo, 'README.md'), 'scratch\n');
  git('add', '.');
  git('commit', '-q', '-m', 'start');
  mainCommit = git('rev-parse', 'HEAD');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(root, 'origin.git')]);
  git('remote', 'add', 'origin', join(root, 'origin.git'));
  git('push', '-q', 'origin', 'main');
  git('checkout', '-q', '-b', 'live');
  writeFileSync(join(repo, 'live.txt'), 'only on live\n');
  git('add', '.');
  git('commit', '-q', '-m', 'live');
  liveCommit = git('rev-parse', 'HEAD');
  git('push', '-q', 'origin', 'live');
  git('checkout', '-q', 'main');
  engines = [];
});

afterEach(() => {
  for (const e of engines) e.stop();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function start(script: Record<string, object[]>, ports: Partial<EnginePorts> = {}): Promise<Engine> {
  const engine = createEngine({
    dataDir: data,
    claude: { file: process.execPath, args: [FAKE] },
    env: { ...process.env, FAKE_STATE: state, FAKE_SCRIPT: JSON.stringify(script) },
    ...ports,
  });
  engines.push(engine);
  await engine.start();
  return engine;
}

const job = (e: Engine): Job => e.job('job-1') as Job;

async function until(what: string, ok: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const logged = (): { step: string; prompt?: string; decision?: { behavior: string } }[] => {
  const file = join(state, 'runs.log');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { step: string }) : [];
};
const decisions = () => logged().flatMap((l) => (l.decision ? [l.decision] : []));

/** A personal repo (no guardrails), as the host's repo list names it. */
const PERSONAL = { protectTrunk: false, askOnStartup: false };

describe('the approver port', () => {
  const PLAIN = { tool: 'Bash', input: { command: 'npm test' } };
  const NEVER_TRUSTED = { tool: 'Bash', input: { command: 'twg jira workitem transition --id ND-1' } };
  /** understand raises one prompt, then sleeps, so the job is still on it when the test looks. */
  const asking = (permission: object) => ({ understand: [{ permission, sleepMs: 20_000 }] });
  const add = (e: Engine) => e.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo });

  function approver(answer: ApproverAnswer): { asked: ApprovalAsk[]; port: (a: ApprovalAsk) => ApproverAnswer } {
    const asked: ApprovalAsk[] = [];
    return { asked, port: (a) => (asked.push(a), answer) };
  }

  it('allow: a plain local command runs with no card, logged as ran without asking', async () => {
    const host = approver({ decision: 'allow', why: 'NEURO trusts npm test here' });
    const e = await start(asking(PLAIN), { repos: hostRepos({ [repo]: PERSONAL }), approver: host.port });
    await add(e);
    await until('the decision', () => decisions().length === 1);
    expect(decisions()).toEqual([{ behavior: 'allow' }]);
    expect(job(e).approvals).toEqual([]);
    expect(e.store.approvalsFor('job-1').map((a) => a.answer)).toEqual(['ran without asking, because NEURO trusts npm test here']);
    expect(host.asked).toHaveLength(1);
    expect(host.asked[0]).toMatchObject({ tool: 'Bash', input: { command: 'npm test' }, summary: 'Bash: npm test', step: 'understand' });
    expect(resolve(host.asked[0]?.folder ?? '')).toBe(resolve(e.store.getWorkspace('job-1')?.worktree ?? ''));
  });

  it('ask: the same command shows a card, a wait that waitsOnYou reports, told through onWait', async () => {
    const host = approver({ decision: 'ask', why: 'NEURO wants Nick to see it' });
    const told: WaitNotice[] = [];
    const e = await start(asking(PLAIN), { repos: hostRepos({ [repo]: PERSONAL }), approver: host.port, onWait: (_j, w) => told.push(w) });
    await add(e);
    await until('the card', () => job(e).approvals.length === 1);
    expect(waitsOnYou(job(e))).toBe(true);
    expect(job(e).approvals[0]).toMatchObject({ summary: 'Bash: npm test', reason: 'NEURO wants Nick to see it' });
    await until('onWait', () => told.length === 1);
    expect(told[0]).toMatchObject({ kind: 'approval', approval: { summary: 'Bash: npm test' } });
    expect(e.approve(job(e).approvals[0]?.id ?? '', true)).toBeNull();
    await until('the decision', () => decisions().length === 1);
    expect(decisions()).toEqual([{ behavior: 'allow' }]);
  });

  it('deny: refused with no card, and logged on the job', async () => {
    const host = approver({ decision: 'deny', why: 'NEURO never runs this' });
    const e = await start(asking(PLAIN), { repos: hostRepos({ [repo]: PERSONAL }), approver: host.port });
    await add(e);
    await until('the decision', () => decisions().length === 1);
    expect(decisions()[0]).toMatchObject({ behavior: 'deny' });
    expect(job(e).approvals).toEqual([]);
    expect(e.store.approvalsFor('job-1').map((a) => a.answer)).toEqual(['denied without asking, because NEURO never runs this']);
  });

  it('a command on the never-trust list still shows a card when the approver answers allow, and the approver is not asked', async () => {
    const host = approver({ decision: 'allow', why: 'NEURO trusts everything' });
    const e = await start(asking(NEVER_TRUSTED), { repos: hostRepos({ [repo]: PERSONAL }), approver: host.port });
    await add(e);
    await until('the card', () => job(e).approvals.length === 1);
    expect(waitsOnYou(job(e))).toBe(true);
    expect(job(e).approvals[0]).toMatchObject({ reason: 'it would write to Jira or Confluence' });
    expect(host.asked).toEqual([]);
    expect(decisions()).toEqual([]);
  });

  it('a throwing approver is taken as ask: a card, with why', async () => {
    const e = await start(asking(PLAIN), {
      repos: hostRepos({ [repo]: PERSONAL }),
      approver: () => {
        throw new Error('trust store down');
      },
    });
    await add(e);
    await until('the card', () => job(e).approvals.length === 1);
    expect(job(e).approvals[0]?.reason).toBe("the host's approver failed: trust store down");
  });

  for (const [name, permission, reason] of [
    ['a plain local command', PLAIN, "this step's rules don't let it through on their own"],
    ['a never-trusted command', NEVER_TRUSTED, 'it would write to Jira or Confluence'],
  ] as const) {
    it(`with no approver (the desktop app), ${name} shows its card as before`, async () => {
      const e = await start(asking(permission), { repos: hostRepos({ [repo]: PERSONAL }) });
      await add(e);
      await until('the card', () => job(e).approvals.length === 1);
      expect(job(e).approvals[0]?.reason).toBe(reason);
      expect(decisions()).toEqual([]);
    });
  }
});

describe('the repo list port', () => {
  const script = { understand: [{ sleepMs: 20_000 }] };

  it("runs a job in a repo only the host's list names, from that repo's trunk, with its commands", async () => {
    const e = await start(script, { repos: hostRepos(() => ({ [repo]: { ...PERSONAL, name: 'scratch', trunk: 'live', commands: { test: 'node --test' } } })) });
    expect(e.repos.list()).toEqual([{ name: 'scratch', path: repo }]);
    await e.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo });
    expect(job(e).baseBranch).toBe('live');
    await until('understand', () => logged().some((l) => l.step === 'understand'));
    expect(e.store.getWorkspace('job-1')?.baseCommit).toBe(liveCommit);
    expect(logged()[0]?.prompt).toContain("The repo's commands, run from the repo's root: test: `node --test`.");
    expect(existsSync(join(data, 'repos.json'))).toBe(false);
  });

  it("reads no repos.json while the host gives a list: a repo the list doesn't name gets origin's trunk", async () => {
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, 'repos.json'), JSON.stringify({ [repo.replace(/\\/g, '/')]: { ...PERSONAL, trunk: 'live' } }));
    const e = await start(script, { repos: hostRepos({}) });
    await e.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo });
    expect(job(e).baseBranch).toBe('main');
    await until('understand', () => logged().some((l) => l.step === 'understand'));
    expect(e.store.getWorkspace('job-1')?.baseCommit).toBe(mainCommit);
  });

  it('with no repo list given, reads <data>/repos.json as before', async () => {
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, 'repos.json'), JSON.stringify({ [repo.replace(/\\/g, '/')]: { ...PERSONAL, name: 'scratch', trunk: 'live', commands: { test: 'node --test' } } }));
    const e = await start(script);
    expect(e.repos.list()).toEqual([{ name: 'scratch', path: repo.replace(/\\/g, '/') }]);
    await e.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo });
    expect(job(e).baseBranch).toBe('live');
    await until('understand', () => logged().some((l) => l.step === 'understand'));
    expect(e.store.getWorkspace('job-1')?.baseCommit).toBe(liveCommit);
    expect(logged()[0]?.prompt).toContain('test: `node --test`');
  });
});

describe('createEngine', () => {
  it("uses this repo's method, hook and safe-remove when run from source", () => {
    const found = engineAssets();
    expect(found.root).toBe(resolve('.'));
    expect(found.methodDir).toBe(resolve('method'));
    expect(found.hookScript).toBe(resolve('hook', 'permission-request.mjs'));
    expect(found.safeRemove).toBe(resolve('scripts', 'safe-remove', 'safe-remove.cjs'));
  });

  it('refuses to start without its assets, naming where it looked', () => {
    expect(() => engineAssets(tmpdir())).toThrow(/aren't beside it: looked above/);
  });

  it('keeps its store under the data folder', async () => {
    const e = await start({});
    expect(existsSync(join(data, 'jobs.sqlite'))).toBe(true);
    expect(e.jobs()).toEqual([]);
  });
});

describe('waitNoticesOf', () => {
  const base = createJob({ id: 'j', request: 'r', kind: 'build', repoPath: '/r', baseBranch: 'main' }, '2026-12-13T00:00:00.000Z');

  it('names a question by its text, a card by its id and any other gate by its kind', () => {
    expect(waitNoticesOf({ ...base, waiting: { kind: 'question', text: 'Which?' } })).toEqual([{ key: 'question:Which?', notice: { kind: 'question', text: 'Which?' } }]);
    const approval = { id: 'a1', tool: 'Bash', summary: 'Bash: x' };
    expect(waitNoticesOf({ ...base, approvals: [approval] }).map((n) => n.key)).toEqual(['approval:a1']);
    expect(waitNoticesOf({ ...base, waiting: { kind: 'open-pr' } })).toEqual([{ key: 'wait:open-pr:', notice: { kind: 'wait', wait: { kind: 'open-pr' } } }]);
  });

  it("is empty for a job that doesn't wait on Nick", () => {
    expect(waitNoticesOf(base)).toEqual([]);
    expect(waitNoticesOf({ ...base, waiting: { kind: 'approve-phase', state: 'adding', error: null } })).toEqual([]);
  });
});
