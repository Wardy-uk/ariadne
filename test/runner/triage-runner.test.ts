// A triage job through the real Runner with the fake claude: one understand step in a plain folder, no worktree, no branch,
// ending in one verdict (or a stop saying why), and nothing sent anywhere.

import { execFileSync } from '../helpers/proc.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Job, isAnswered, isHandedOff, isTriaged, waitsOnYou } from '../../src/core/job.js';
import { DRAFT_NOTE } from '../../src/core/triage.js';
import { type Exec, exec as realExec } from '../../src/runner/exec.js';
import { absoluteRulePath } from '../../src/runner/permissions.js';
import { Runner, type RunnerOptions } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';

vi.setConfig({ testTimeout: 30_000 });

const FAKE = resolve('test/runner/fake-claude.mjs');
const HOOK = resolve('hook/permission-request.mjs');
const SAFE_REMOVE = resolve('test/runner/fake-safe-remove.mjs');

let root: string;
let repo: string;
let state: string;
let stores: Store[];
let runners: Runner[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-triage-'));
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
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [repo]: { name: 'scratch' } }));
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
  const options: RunnerOptions = {
    store,
    dataDir: join(root, 'data'),
    claude: { file: process.execPath, args: [FAKE] },
    hookScript: HOOK,
    safeRemove: SAFE_REMOVE,
    approvalTimeoutMs: 60_000,
    env: { ...process.env, FAKE_STATE: state, FAKE_SCRIPT: JSON.stringify(script) },
    ...extra,
  };
  const runner = new Runner(options);
  runners.push(runner);
  await runner.start();
  return runner;
}

const jobOf = (): Job => (stores[stores.length - 1] as Store).getJob('job-1') as Job;
async function until(what: string, ok: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}. Job: ${JSON.stringify(jobOf())}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

interface LoggedRun {
  step: string;
  prompt: string;
  cwd: string;
  settings: string;
  message?: string;
  decision?: unknown;
}
const runsOf = (step: string): LoggedRun[] => {
  const file = join(state, 'runs.log');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as LoggedRun)
    .filter((r) => r.step === step && r.message === undefined && r.decision === undefined);
};
const settingsOf = (run: LoggedRun | undefined) =>
  JSON.parse(readFileSync(run?.settings ?? '', 'utf8')) as { permissions: { allow: string[]; ask: string[]; deny: string[] } };

const addTriage = (r: Runner) => r.add({ id: 'job-1', request: 'Triage ND-7', kind: 'triage', ticketKey: 'ND-7', repoPath: '', baseBranch: '' });

const EVIDENCE = '\n## Evidence\n\n- ND-7: the customer lists the missing row\n';
const GOOD = `Verdict: code fix\nConfidence: high\nCheap check: none\nNext step: Hand it to the dev team.\nSummary: The export drops the last row.\n${EVIDENCE}`;
const verdict = (text: string) => ({ write: { '.work-loop/verdict.md': text } });

/** A fake twg: every call is recorded; reads answer as twg does (ND-7 is In Progress, assigned to someone else, linked to NT-9). */
const twg = () => {
  const calls: { command: string; args: string[] }[] = [];
  const exec: Exec = async (file, args, opts) => {
    if (file !== 'twg') return realExec(file, args, opts);
    const command = args.slice(0, args.findIndex((a) => a.startsWith('-'))).join(' ');
    calls.push({ command, args });
    if (command === 'user get') return { code: 0, stdout: JSON.stringify({ data: { accountId: 'acc-nick', name: 'Nick Ward' } }), stderr: '' };
    if (command === 'jira workitem comment create') return { code: 0, stdout: JSON.stringify({ data: { id: '55' } }), stderr: '' };
    if (command === 'jira workitem comment query') return { code: 0, stdout: JSON.stringify({ data: [{ id: '55', created: new Date().toISOString(), jsdPublic: false }] }), stderr: '' };
    const issue = { key: 'ND-7', status: { name: 'To Do' }, assignee: { accountId: 'someone-else' }, issuelinks: [{ inwardIssue: { key: 'NT-9' } }] };
    return { code: 0, stdout: JSON.stringify({ data: command.startsWith('jira workitem get') ? [issue] : {} }), stderr: '' };
  };
  const writes = () => calls.filter((c) => /^jira workitem (comment create|update|transition|edit)/.test(c.command));
  return { exec, calls, writes, created: () => calls.filter((c) => c.command === 'jira workitem comment create') };
};

describe('a triage job drafts only its verdict write (claim never proposed)', () => {
  for (const [key, expected, kind, title] of [
    ['ND-7', 1, 'comment', 'Post as comment on ND-7'],
    ['NT-9', 1, 'internal-note', 'Internal note on NT-9'],
  ] as const) {
    it(`${key}: nothing is read or written before the verdict, then one ${kind} card waits, written once only when approved`, async () => {
      const t = twg();
      const runner = await startRunner({ understand: [{ sleepMs: 400, write: { '.work-loop/verdict.md': GOOD } }] }, { exec: t.exec });
      await runner.add({ id: 'job-1', request: `Triage ${key}`, kind: 'triage', ticketKey: key, repoPath: '', baseBranch: '' });
      await until('understand to run', () => jobOf().step === 'understand');
      // At start: no claim card, no read, no twg call at all.
      expect(jobOf().jiraWrites).toEqual([]);
      expect(t.calls).toEqual([]);

      await until('the verdict drafted', () => jobOf().jiraWrites.some((w) => w.id.startsWith('verdict-')));
      const writes = jobOf().jiraWrites;
      expect(writes.map((w) => [w.id, w.kind, w.ticket, w.state, w.title])).toEqual([['verdict-1', kind, key, 'proposed', title]]);
      expect(expected).toBe(writes.length);
      expect(jobOf().stage).toBe('done');
      expect(waitsOnYou(jobOf())).toBe(true);
      expect(writes[0]?.value).toContain('Triage: code fix (high confidence): Hand it to the dev team.');
      expect(writes[0]?.value).not.toMatch(/[[\]]/);
      // Nothing written without approval; no assign, transition or labs at any point.
      expect(t.writes()).toEqual([]);

      expect(runner.dispatch('job-1', { type: 'JiraWriteApproved', id: 'verdict-1' })).toBeNull();
      await until('the write made', () => jobOf().jiraWrites.find((w) => w.id === 'verdict-1')?.state === 'done');
      expect(t.writes().map((c) => c.command)).toEqual(['jira workitem comment create']);
      expect(t.created()[0]?.args).toContain(key);
      if (key.startsWith('NT-')) expect(t.created()[0]?.args).toContain('--internal');
      else expect(t.created()[0]?.args).not.toContain('--internal');
      expect(waitsOnYou(jobOf())).toBe(false);
    });
  }
});

describe('a triage job (checks 2, 5, 6 and 7)', () => {
  it('runs understand alone in a plain folder, with a prompt that names the ticket, the six verdicts and the cheap checks, and ends in Done', async () => {
    const t = twg();
    const runner = await startRunner({ understand: [verdict(GOOD)] }, { exec: t.exec });
    await addTriage(runner);
    await until('the triage to end', () => jobOf().stage === 'done');
    await until('the verdict drafted', () => jobOf().jiraWrites.some((w) => w.id === 'verdict-1'));

    const job = jobOf();
    expect(job.outcome).toMatchObject({ kind: 'verdict', verdict: { verdict: 'code-fix', confidence: 'high', nextStep: 'Hand it to the dev team.' } });
    expect(isTriaged(job)).toBe(true);
    expect(isAnswered(job)).toBe(false);
    expect(isHandedOff(job)).toBe(false);
    expect(job.closed).toBeNull();
    expect(job.stopped).toBeNull();
    // A triage never claims: no claim write, and the only thing waiting on the owner is the verdict's own card, proposed and unwritten.
    expect(job.jiraWrites.some((w) => w.id.startsWith('claim-') || w.id === 'read-claim')).toBe(false);
    expect(job.jiraWrites.map((w) => [w.id, w.state])).toEqual([['verdict-1', 'proposed']]);
    expect(waitsOnYou(job)).toBe(true);
    expect(t.writes()).toEqual([]);

    // Understand only: no plan, build, review or open-pr ran.
    for (const step of ['plan', 'build', 'review', 'fix', 'recheck', 'open-pr']) expect(runsOf(step)).toEqual([]);
    expect(runsOf('understand')).toHaveLength(1);

    // A folder of its own under the work root, not a worktree, with no branch and no PR.
    const run = runsOf('understand')[0] as LoggedRun;
    expect(run.cwd.replace(/\\/g, '/')).toContain('/work/triage/job-1');
    expect(existsSync(join(run.cwd, '.git'))).toBe(false);
    const w = (stores[0] as Store).getWorkspace('job-1');
    expect(w?.branch).toBe('');
    expect(job.prUrl).toBeFalsy();
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo }).toString();
    expect(git('worktree', 'list').trim().split('\n')).toHaveLength(1);
    expect(git('branch', '--list', 'work-loop/*').trim()).toBe('');
    expect(git('status', '--porcelain').trim()).toBe('');

    // The prompt.
    expect(run.prompt).toContain('/work-loop:understand');
    expect(run.prompt).toContain('This job is a triage of ND-7 alone');
    expect(run.prompt).toContain('Change nothing and send nothing');
    for (const v of ['close', 'reply', 'support fix', 'code fix', 'escalate', 'need information']) expect(run.prompt).toContain(v);
    expect(run.prompt).toMatch(/cheap checks first[\s\S]*already fixed, duplicate, linked cluster, waiting on someone/);
    expect(run.prompt).toContain('verdict.md');
    // It searches the known repos read-only, as an investigation does.
    expect(run.prompt).toContain(`scratch (${repo})`);
  });

  it("gets an investigation's read-only rules: reads the known repos, edits none, and any command asks", async () => {
    const runner = await startRunner({ understand: [verdict(GOOD)] }, { exec: twg().exec });
    await addTriage(runner);
    await until('the triage to end', () => jobOf().stage === 'done');
    const rules = settingsOf(runsOf('understand')[0]).permissions;
    const repoRule = `${absoluteRulePath(repo)}/**`;
    expect(rules.allow).toContain(`Read(${repoRule})`);
    expect(rules.deny).toContain(`Edit(${repoRule})`);
    // No blanket Bash: a write through the shell raises a card; it is never allowed outright.
    expect(rules.allow).not.toContain('Bash');
    expect(rules.allow.filter((r) => r.startsWith('Bash(') && /(>|tee|rm |git push|twg|gh )/.test(r))).toEqual([]);
    expect(rules.allow.filter((r) => /^(Edit|Write)/.test(r) && !r.includes('.work-loop') && !r.includes('triage'))).toEqual([]);
  });

  it('an unusable verdict stops the job with why, and Resume runs understand again', async () => {
    const runner = await startRunner({ understand: [verdict(GOOD.replace('code fix', 'maybe')), verdict(GOOD)] }, { exec: twg().exec });
    await addTriage(runner);
    await until('the stop', () => jobOf().stopped !== null);
    expect(jobOf().stopped?.reason).toBe('verdict.md: "maybe" is not a verdict (close, reply, support fix, code fix, escalate, need information)');
    expect(jobOf().stage).not.toBe('done');
    expect(runner.dispatch('job-1', { type: 'Resume' })).toBeNull();
    await until('the triage to end', () => jobOf().stage === 'done');
    expect(jobOf().outcome?.kind).toBe('verdict');
    expect(runsOf('understand')).toHaveLength(2);
  });

  it('a verdict beside finding.md stops "exactly one"', async () => {
    const both = { write: { '.work-loop/verdict.md': GOOD, '.work-loop/finding.md': 'Summary: an answer\n' } };
    const runner = await startRunner({ understand: [both] });
    await addTriage(runner);
    await until('the stop', () => jobOf().stopped !== null);
    expect(jobOf().stopped?.reason).toBe('triage must end with exactly one verdict.md (it also wrote finding.md)');
  });

  it('no verdict.md at all stops saying so', async () => {
    const runner = await startRunner({ understand: [{ write: { '.work-loop/notes.md': 'nothing useful\n' } }] });
    await addTriage(runner);
    await until('the stop', () => jobOf().stopped !== null);
    expect(jobOf().stopped?.reason).toBe('the triage ended without verdict.md');
  });

  it('stop.md closes it', async () => {
    const runner = await startRunner({ understand: [{ write: { '.work-loop/stop.md': 'Told to stop.' } }] });
    await addTriage(runner);
    await until('the job to close', () => jobOf().closed !== null);
    expect(jobOf().closed?.reason).toBe('understand stopped it: Told to stop.');
  });

  it('question.md raises the question card', async () => {
    const runner = await startRunner({ understand: [{ ask: 'Which of the two tickets is meant?' }] });
    await addTriage(runner);
    await until('the question', () => jobOf().waiting?.kind === 'question');
    expect(jobOf().waiting).toMatchObject({ kind: 'question', text: 'Which of the two tickets is meant?' });
    expect(waitsOnYou(jobOf())).toBe(true);
  });

  it('a draft reply is text on the job and in the verdict card for a person to edit; ARIADNE sends nothing and Skip writes nothing', async () => {
    const support = `Verdict: support fix\nConfidence: low\nCheap check: none\nNext step: Run the steps.\nSummary: A re-run fixes it.\n${EVIDENCE}\n## Steps\n\n1. Re-run it.\n\n## Check it worked\n\nThe row is back.\n\n## Draft reply\n\nHello, we re-ran it.\n`;
    const t = twg();
    const runner = await startRunner({ understand: [verdict(support)] }, { exec: t.exec });
    await addTriage(runner);
    await until('the triage to end', () => jobOf().stage === 'done');
    expect(jobOf().outcome).toMatchObject({ kind: 'verdict', verdict: { draftReply: 'Hello, we re-ran it.', steps: ['Re-run it.'], check: 'The row is back.' } });
    await until('the verdict drafted', () => jobOf().jiraWrites.some((w) => w.id === 'verdict-1'));
    expect(jobOf().jiraWrites.find((w) => w.id === 'verdict-1')?.value).toContain(`Draft reply (${DRAFT_NOTE}):\nHello, we re-ran it.`);
    expect(runner.dispatch('job-1', { type: 'JiraWriteSkipped', id: 'verdict-1' })).toBeNull();
    expect(t.created()).toEqual([]);
    expect(waitsOnYou(jobOf())).toBe(false);
    expect(runner.dispatch('job-1', { type: 'Clear' })).toBeNull();
    await runner.settled('job-1');
    expect(existsSync(join(runsOf('understand')[0]?.cwd ?? '', '.work-loop', 'verdict.md'))).toBe(true);
  });
});
