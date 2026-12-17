// A follow-up on a Jira draft, end to end with the fake claude: it resumes the session that drafted the text, with
// Read, Grep and Glob only; the reply replaces the draft; the card waits again; nothing is posted; a failure keeps the draft.

import { execFileSync } from '../helpers/proc.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Job, draftsOf, waitsOnYou } from '../../src/core/job.js';
import { type Exec, exec as realExec } from '../../src/runner/exec.js';
import { Runner, type RunnerOptions } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';

// Each step spawns node a few times (auth check, fake claude, git): slow on Windows, so allow more than 5s.
vi.setConfig({ testTimeout: 30_000 });

const FAKE = resolve('test/runner/fake-claude.mjs');
const HOOK = resolve('hook/permission-request.mjs');
const SAFE_REMOVE = resolve('test/runner/fake-safe-remove.mjs');
const FINDING = '# Finding\nSummary: 42 members are on the old plan\n\n## Asked\nHow many?\n\n## Found\n42.\n\n## Evidence\nND-7\n\n## Suggested reply\nThere are 42.\n\n## Still unknown\nNothing.\n';

let root: string;
let repo: string;
let state: string;
let stores: Store[];
let runners: Runner[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-revise-'));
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

type Script = Record<string, object[]>;

async function startRunner(script: Script, extra: Partial<RunnerOptions> = {}): Promise<Runner> {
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
    env: { ...process.env, FAKE_STATE: state, FAKE_SCRIPT: JSON.stringify(script) },
  });
  runners.push(runner);
  await runner.start();
  return runner;
}

const store = (): Store => stores[stores.length - 1] as Store;
const jobOf = (): Job => store().getJob('job-1') as Job;
const writeOf = (id = 'finding-1') => jobOf().jiraWrites.find((w) => w.id === id)!;

async function until(what: string, ok: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}. Job: ${JSON.stringify(jobOf())}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

interface LoggedRun {
  step: string;
  sessionId: string;
  resume: boolean;
  argv: string[];
  prompt: string;
  pluginDir: string | null;
  cwd: string;
  settings: string;
  model: string | null;
  effort: string | null;
  decision?: unknown;
  message?: string;
}
const logLines = (): LoggedRun[] => (existsSync(join(state, 'runs.log')) ? readFileSync(join(state, 'runs.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as LoggedRun) : []);
const runsOf = (step: string): LoggedRun[] => logLines().filter((l) => l.step === step && l.decision === undefined && l.message === undefined);

/** A fake twg: every call is recorded; reads answer as twg does. */
function twg() {
  const calls: string[] = [];
  const jiraExec: Exec = async (file, args, opts) => {
    if (file !== 'twg') return realExec(file, args, opts);
    const command = args.slice(0, args.findIndex((a) => a.startsWith('-'))).join(' ');
    calls.push(command);
    if (command === 'user get') return { code: 0, stdout: JSON.stringify({ data: { accountId: 'acc-nick', name: 'Nick Ward' } }), stderr: '' };
    if (command === 'jira workitem comment create') return { code: 0, stdout: JSON.stringify({ data: { id: '55' } }), stderr: '' };
    if (command === 'jira workitem comment query') return { code: 0, stdout: JSON.stringify({ data: [{ id: '55', created: new Date().toISOString(), jsdPublic: false }] }), stderr: '' };
    const issue = { key: 'ND-7', status: { name: 'In Progress' }, assignee: { accountId: 'acc-nick' }, issuelinks: [{ inwardIssue: { key: 'NT-9' } }] };
    return { code: 0, stdout: JSON.stringify({ data: command.startsWith('jira workitem get') ? [issue] : {} }), stderr: '' };
  };
  const writes = (): string[] => calls.filter((c) => /create|transition|update|attachment/.test(c));
  return { jiraExec, calls, writes };
}

/** A finding job at its comment card: the claim's cards skipped, nothing posted. */
async function atFindingCard(script: Script, notes: string[] = []) {
  const t = twg();
  const runner = await startRunner({ understand: [{ write: { '.work-loop/finding.md': FINDING } }], ...script }, { exec: t.jiraExec, notify: (_id, text) => notes.push(text) });
  await runner.add({ id: 'job-1', request: 'Read ND-7 and answer it', kind: 'ticket', ticketKey: 'ND-7', repoPath: repo });
  await until('the claim drafted', () => jobOf().jiraWrites.some((w) => w.id === 'claim-1'));
  for (const id of ['claim-1', 'claim-2']) {
    await until(`${id} next`, () => jobOf().jiraWrites.find((w) => w.id === id)?.state === 'proposed');
    expect(runner.dispatch('job-1', { type: 'JiraWriteSkipped', id })).toBeNull();
  }
  await until('the finding drafted', () => jobOf().jiraWrites.some((w) => w.id === 'finding-1'));
  await until('the comment waits', () => writeOf().state === 'proposed');
  return { runner, t };
}

const ask = (runner: Runner, text = 'EDITED draft', instruction = 'shorter, and say this is a data check') =>
  runner.dispatch('job-1', { type: 'JiraWriteRevise', id: 'finding-1', text, instruction });

describe('a follow-up on the finding\'s comment', () => {
  it('resumes the drafting session with his edited text, replaces the draft, and posts nothing (checks 6, 8 and 9)', async () => {
    const notes: string[] = [];
    const { runner, t } = await atFindingCard({ revise: [{ reply: '  The data check says 42.  ', cost: 0.07 }] }, notes);
    const original = writeOf().value;
    const author = jobOf().sessions.author;
    expect(author).not.toBeNull();
    const before = t.calls.length;
    const runsBefore = store().runsFor('job-1').length;

    expect(ask(runner)).toBeNull();
    expect(writeOf().revising).toBe(true);
    await until('the revision back', () => writeOf().revising !== true);

    // One run, resuming the author session in the job's worktree, on understand's model and effort.
    const [run, ...more] = runsOf('revise');
    expect(more).toEqual([]);
    expect(run).toMatchObject({ resume: true, sessionId: author, model: 'sonnet', effort: 'medium' });
    expect(resolve(run?.cwd ?? '')).toBe(resolve(store().getWorkspace('job-1')?.worktree ?? ''));
    expect(run?.prompt).toContain('EDITED draft');
    expect(run?.prompt).toContain('shorter, and say this is a data check');
    expect(run?.prompt).not.toContain(original);

    // The reply, trimmed, is the card's text. The card waits again, on the same write.
    expect(writeOf()).toMatchObject({ value: 'The data check says 42.', state: 'proposed', reviseError: null });
    expect(waitsOnYou(jobOf())).toBe(true);
    // The earlier texts are kept: the draft as it was and the one the revision started from.
    expect(draftsOf(writeOf())).toEqual([original, 'EDITED draft']);
    expect(notes.some((n) => n.includes('asked Claude to revise') && n.includes('shorter, and say this is a data check'))).toBe(true);
    expect(notes.some((n) => n.includes('revised'))).toBe(true);

    // Nothing was posted or moved: twg wasn't called at all, no card was raised, no other step started.
    expect(t.calls.length).toBe(before);
    expect(t.writes()).toEqual([]);
    expect(jobOf().approvals).toEqual([]);
    expect(logLines().filter((l) => l.decision !== undefined)).toEqual([]);
    expect(runsOf('understand')).toHaveLength(1);
    for (const step of ['plan', 'build', 'review', 'fix', 'recheck', 'chat']) expect(runsOf(step)).toEqual([]);
    expect(jobOf().prUrl).toBeNull();

    // The run is on the job like any other: an understand run with its model, effort and cost, never marked running.
    const runs = store().runsFor('job-1');
    expect(runs).toHaveLength(runsBefore + 1);
    const recorded = runs[runs.length - 1]!;
    expect(recorded).toMatchObject({ step: 'understand', model: 'sonnet', effort: 'medium', outcome: 'finished', costUsd: 0.07, apiKeySource: 'none' });
    expect(recorded.endedAt).not.toBeNull();
    expect(jobOf().running).toBe(false);
  });

  it('has no way to approve, post, skip or write to Jira: Read, Grep and Glob, no hook, no plugin (check 7)', async () => {
    const { runner } = await atFindingCard({ revise: [{ reply: 'Shorter.' }] });
    expect(ask(runner)).toBeNull();
    await until('the revision back', () => writeOf().revising !== true);
    const run = runsOf('revise')[0]!;
    const flag = (name: string): string | undefined => run.argv[run.argv.indexOf(name) + 1];
    expect(flag('--tools')).toBe('Read,Grep,Glob');
    expect(flag('--allowedTools')).toBe('Read,Grep,Glob');
    for (const tool of ['Bash', 'Edit', 'Write', 'WebFetch', 'PowerShell']) expect((flag('--disallowedTools') ?? '').split(',')).toContain(tool);
    expect(run.pluginDir).toBeNull();
    const settings = JSON.parse(readFileSync(run.settings, 'utf8')) as { permissions: { allow?: string[] }; hooks?: unknown };
    expect(settings.hooks).toBeUndefined();
    expect(settings.permissions.allow).toBeUndefined();
  });

  it('refuses Post and Skip while it is revising, and answers only one follow-up at a time', async () => {
    const { runner, t } = await atFindingCard({ revise: [{ sleepMs: 1500, reply: 'Slow.' }] });
    expect(ask(runner)).toBeNull();
    expect(runner.dispatch('job-1', { type: 'JiraWriteApproved', id: 'finding-1' })).toContain('still revising');
    expect(runner.dispatch('job-1', { type: 'JiraWriteSkipped', id: 'finding-1' })).toContain('still revising');
    expect(ask(runner, 'x', 'again')).toContain('already revising');
    await until('the revision back', () => writeOf().revising !== true);
    expect(writeOf().value).toBe('Slow.');
    expect(runsOf('revise')).toHaveLength(1);
    expect(t.writes()).toEqual([]);
    // Nick still presses Post: only then does anything reach Jira, with the revised text.
    expect(runner.dispatch('job-1', { type: 'JiraWriteApproved', id: 'finding-1', value: writeOf().value })).toBeNull();
    await until('the comment written', () => writeOf().state === 'done');
    expect(t.writes()).toEqual(['jira workitem comment create']);
  });

  it('masks a key-like secret in the reply before it is kept (check 11)', async () => {
    const { runner } = await atFindingCard({ revise: [{ reply: 'Use ghp_abcdefghijklmnopqrstuvwxyz0123456789 to log in' }] });
    expect(ask(runner)).toBeNull();
    await until('the revision back', () => writeOf().revising !== true);
    expect(writeOf().value).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(writeOf().value).toContain('[hidden]');
  });
});

describe('a revision that fails (check 10)', () => {
  it('keeps the draft with why, and asking again then works', async () => {
    const { runner } = await atFindingCard({ revise: [{ fail: 'the model fell over' }, { reply: 'Second time lucky.' }] });
    const original = writeOf().value;
    expect(ask(runner)).toBeNull();
    await until('the failure', () => writeOf().revising !== true);
    expect(writeOf().value).toBe(original);
    expect(writeOf().reviseError).toContain('the model fell over');
    expect(writeOf().reviseError).not.toContain('\n');
    expect(draftsOf(writeOf())).toEqual([]);
    expect(writeOf().state).toBe('proposed');
    expect(waitsOnYou(jobOf())).toBe(true);
    expect(store().runsFor('job-1').at(-1)).toMatchObject({ step: 'understand', outcome: 'failed' });

    expect(ask(runner, original, 'try again')).toBeNull();
    expect(writeOf().reviseError).toBeNull();
    await until('the second revision', () => writeOf().revising !== true);
    expect(writeOf()).toMatchObject({ value: 'Second time lucky.', reviseError: null });
    expect(runsOf('revise')).toHaveLength(2);
  });

  it('says so when claude is signed out, with the draft untouched', async () => {
    const { runner } = await atFindingCard({ revise: [{ reply: 'Fine.' }] });
    writeFileSync(join(state, 'auth'), 'signed-out');
    const original = writeOf().value;
    expect(ask(runner)).toBeNull();
    await until('the failure', () => writeOf().revising !== true);
    expect(writeOf().value).toBe(original);
    expect(writeOf().reviseError).toContain('sign in');
    expect(runsOf('revise')).toEqual([]);
    rmSync(join(state, 'auth'));
    expect(ask(runner)).toBeNull();
    await until('it worked once signed in', () => writeOf().revising !== true && writeOf().value === 'Fine.');
  });

  it('says so when the drafting session is gone, and when it has no reply', async () => {
    const { runner } = await atFindingCard({ revise: [{ reply: '   ' }] });
    const original = writeOf().value;
    expect(ask(runner)).toBeNull();
    await until('the empty reply', () => writeOf().revising !== true);
    expect(writeOf()).toMatchObject({ value: original, reviseError: 'claude sent back an empty reply' });
    // No session to resume (a job saved without one): refused with a reason, nothing run.
    store().saveJob({ ...jobOf(), sessions: { ...jobOf().sessions, author: null } });
    const runs = runsOf('revise').length;
    expect(ask(runner)).toBeNull();
    await until('no session', () => writeOf().revising !== true);
    expect(writeOf().reviseError).toContain("isn't there to resume");
    expect(runsOf('revise')).toHaveLength(runs);
    expect(writeOf().value).toBe(original);
  });
});
