// A triage job through the real Runner with the fake claude: one understand step in a plain folder, no worktree, no branch,
// ending in one verdict (or a stop saying why), and nothing sent anywhere.

import { execFileSync } from '../helpers/proc.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { triageViewOf, waitItems } from '../../src/app/board.js';
import { type Job, isAnswered, isHandedOff, isTriaged, waitsOnYou } from '../../src/core/job.js';
import { DRAFT_NOTE } from '../../src/core/triage.js';
import { type Exec, exec as realExec } from '../../src/runner/exec.js';
import { absoluteRulePath } from '../../src/runner/permissions.js';
import { Runner, type RunnerOptions } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';

vi.setConfig({ testTimeout: 90_000 });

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
  // An origin, so a ticket job started in this repo can make its worktree from the trunk.
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(root, 'origin.git')]);
  git('remote', 'add', 'origin', join(root, 'origin.git'));
  git('push', '-q', 'origin', 'main');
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
async function until(what: string, ok: () => boolean, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}. Job: ${JSON.stringify(jobOf())}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
      // `bulk`: this test is about the verdict's own Jira card, so the code fix does not carry on at its verdict, only once approved.
      await runner.add({ id: 'job-1', request: `Triage ${key}`, kind: 'triage', ticketKey: key, repoPath: '', baseBranch: '', bulk: true });
      await until('understand to run', () => jobOf().step === 'understand');
      // At start: no claim card, no read, no twg call at all.
      expect(jobOf().jiraWrites).toEqual([]);
      expect(t.calls).toEqual([]);

      // A bulk triage drafts no Jira card at its verdict (no read, nothing waiting): Approve on a run's review list does.
      await until('the verdict', () => jobOf().stage === 'done');
      await sleep(300);
      expect(jobOf().jiraWrites).toEqual([]);
      expect(t.calls).toEqual([]);
      expect(waitsOnYou(jobOf())).toBe(false);
      expect(runner.dispatch('job-1', { type: 'TriageVerdictApproved', by: 'you' })).toBeNull();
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
      // Approving the bulk code fix also carried it on: no product port here, so the repo isn't certain and one card asks (its
      // own gate, apart from the write). Not now drops it, and nothing else waits.
      expect(jobOf().waiting?.kind).toBe('triage-repo');
      expect(runner.dispatch('job-1', { type: 'TriageRepoLater' })).toBeNull();
      expect(waitsOnYou(jobOf())).toBe(false);
      expect((stores[stores.length - 1] as Store).allJobs().filter((j) => j.kind === 'ticket')).toEqual([]);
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
    expect(run.prompt).toContain('For escalate, draft every Tier 3 field as the skill says');
    expect(run.prompt).toContain('never say a colleague has agreed');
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

describe('a single-ticket code fix carries on into a ticket job (24 Dec 2026)', () => {
  let other: string;
  beforeEach(() => {
    // A second known repo with its own origin, for the cases where the repo is not certain.
    other = join(root, 'other');
    mkdirSync(other);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: other });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    writeFileSync(join(other, 'README.md'), 'other\n');
    git('add', '.');
    git('commit', '-q', '-m', 'start');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(root, 'other-origin.git')]);
    git('remote', 'add', 'origin', join(root, 'other-origin.git'));
    git('push', '-q', 'origin', 'main');
  });

  /** repos.json: `scratch` and `other`, each with the products it serves. */
  const writeRepos = (scratch: string[], others: string[]): void =>
    writeFileSync(
      join(root, 'data', 'repos.json'),
      JSON.stringify({ [repo]: { name: 'scratch', trunk: 'main', products: scratch }, [other]: { name: 'other', trunk: 'main', products: others } }),
    );
  const jobs = (): Job[] => (stores[stores.length - 1] as Store).allJobs();
  const ticketJob = (): Job | undefined => jobs().find((j) => j.kind === 'ticket');
  const BRIEF = (visible: 'yes' | 'no') => ({ write: { '.work-loop/brief.md': `Outcome: change\nWhy: a small fix\nVisible change: ${visible}\n`, '.work-loop/done-when.md': 'The export keeps its last row.\n' } });
  const PLAN = { write: { '.work-loop/plan.md': '# Plan\n' } };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('one repo serves the product: a ticket job is added there with no card, and claims as any ticket job does', async () => {
    writeRepos(['Prod'], []);
    const t = twg();
    const runner = await startRunner({ understand: [verdict(GOOD), BRIEF('no')] }, { exec: t.exec, ticketProduct: async () => 'prod' });
    await addTriage(runner);
    await until('the ticket job', () => ticketJob() !== undefined);

    const ticket = ticketJob() as Job;
    expect(ticket).toMatchObject({ kind: 'ticket', ticketKey: 'ND-7', baseBranch: 'main' });
    expect(ticket.repoPath.replace(/\\/g, '/')).toBe(repo.replace(/\\/g, '/'));
    expect(ticket.request).toContain('ND-7');
    expect(ticket.request).toContain('Hand it to the dev team.');
    expect(ticket.id).toMatch(/^nd-7-/);
    // The triage is handed on, and no card was raised for the repo.
    await until('handedOn', () => jobOf().handedOn != null);
    expect(jobOf().handedOn).toEqual({ jobId: ticket.id, repoName: 'scratch' });
    expect(jobOf().waiting).toBeNull();
    expect(triageViewOfCarried(jobOf())).toBe(`Carried on as ${ticket.id} in scratch`);
    // The ticket job goes through the usual path: it proposes the claim writes as cards, and nothing reaches twg unapproved.
    await until('the claim cards', () => (ticketJob()?.jiraWrites ?? []).some((w) => w.id.startsWith('claim-') && w.state === 'proposed'));
    const claims = (ticketJob()?.jiraWrites ?? []).filter((w) => w.id.startsWith('claim-'));
    expect(claims.length).toBeGreaterThan(0);
    expect(claims.every((w) => w.state === 'proposed')).toBe(true);
    expect(claims.some((w) => w.ticket === 'ND-7')).toBe(true);
    expect(t.writes()).toEqual([]);
    // The triage itself still claims nothing: its one write is the verdict's.
    expect(jobOf().jiraWrites.map((w) => w.id)).toEqual(['verdict-1']);
    // Its gates: with no visible change the build waits for the claim writes (claim-first), as any ticket job's does.
    await until('claim-first', () => ticketJob()?.waiting?.kind === 'claim-first');
    expect(waitsOnYou(ticketJob() as Job)).toBe(true);
  });

  it('a visible change still stops at the plan gate before any build', async () => {
    writeRepos(['Prod'], []);
    const runner = await startRunner({ understand: [verdict(GOOD), BRIEF('yes')], plan: [PLAN] }, { exec: twg().exec, ticketProduct: async () => 'Prod' });
    await addTriage(runner);
    await until('the plan gate', () => ticketJob()?.waiting?.kind === 'approve-plan');
    expect(runsOf('build')).toEqual([]);
    expect(runsOf('plan')).toHaveLength(1);
  });

  describe('the repo is not certain: one card asks', () => {
    const cases: [string, () => void, Partial<RunnerOptions>, string[], RegExp][] = [
      ['no repo serves the product', () => writeRepos([], []), { ticketProduct: async () => 'Prod' }, ['scratch', 'other'], /no repo serves it yet/],
      ['two repos serve it', () => writeRepos(['Prod'], ['PROD']), { ticketProduct: async () => 'Prod' }, ['scratch', 'other'], /more than one repo serves it/],
      ['the product read throws', () => writeRepos(['Prod'], []), { ticketProduct: async () => { throw new Error('twg is down'); } }, ['scratch', 'other'], /couldn't read ND-7's product/],
      ['the ticket has no product', () => writeRepos(['Prod'], []), { ticketProduct: async () => null }, ['scratch', 'other'], /no product/],
      ['there is no product port', () => writeRepos(['Prod'], []), {}, ['scratch', 'other'], /couldn't read ND-7's product/],
    ];
    for (const [name, setup, extra, candidates, why] of cases) {
      it(`${name}: no job is added, and the triage waits on one card listing ${candidates.join(' and ')}`, async () => {
        setup();
        const runner = await startRunner({ understand: [verdict(GOOD)] }, { exec: twg().exec, ...extra });
        await addTriage(runner);
        await until('the which-repo card', () => jobOf().waiting?.kind === 'triage-repo');
        expect(jobs()).toHaveLength(1);
        const wait = jobOf().waiting as { kind: 'triage-repo'; candidates: string[]; why: string };
        expect(wait.candidates).toEqual(candidates);
        expect(wait.why).toMatch(why);
        expect(waitsOnYou(jobOf())).toBe(true);
        expect(waitItems(jobOf()).filter((i) => i.kind === 'triage-repo')).toHaveLength(1);
      });
    }

    it('two repos serving it are the candidates, not every known repo', async () => {
      writeRepos(['Prod'], ['Prod']);
      const runner = await startRunner({ understand: [verdict(GOOD)] }, { exec: twg().exec, ticketProduct: async () => 'Prod' });
      await addTriage(runner);
      await until('the card', () => jobOf().waiting?.kind === 'triage-repo');
      expect((jobOf().waiting as { candidates: string[] }).candidates).toEqual(['scratch', 'other']);
    });

    it('the twg hold counts as unable to read: the port is never called', async () => {
      writeRepos(['Prod'], []);
      const read = vi.fn(async () => 'Prod');
      const runner = await startRunner({ understand: [verdict(GOOD)] }, { exec: twg().exec, ticketProduct: read, jiraAccountHold: () => 'twg is not confirmed' });
      await addTriage(runner);
      await until('the card', () => jobOf().waiting?.kind === 'triage-repo');
      expect(read).not.toHaveBeenCalled();
      expect(jobs()).toHaveLength(1);
    });

    it('Start there adds the job in the repo picked and clears the card; a second press, an unknown path or another job adds nothing', async () => {
      writeRepos([], []);
      const runner = await startRunner({ understand: [verdict(GOOD), BRIEF('no')] }, { exec: twg().exec });
      await addTriage(runner);
      await until('the card', () => jobOf().waiting?.kind === 'triage-repo');

      expect(await runner.startTriageIn('job-1', join(root, 'nowhere'))).toMatch(/isn't a repo ARIADNE knows/);
      expect(await runner.startTriageIn('no-such-job', other)).toMatch(/no longer waiting/);
      expect(jobs()).toHaveLength(1);
      expect(jobOf().waiting?.kind).toBe('triage-repo');

      expect(await runner.startTriageIn('job-1', other)).toBeNull();
      const ticket = ticketJob() as Job;
      expect(ticket).toMatchObject({ kind: 'ticket', ticketKey: 'ND-7', baseBranch: 'main' });
      expect(ticket.repoPath.replace(/\\/g, '/')).toBe(other.replace(/\\/g, '/'));
      expect(jobOf().handedOn).toEqual({ jobId: ticket.id, repoName: 'other' });
      expect(jobOf().waiting).toBeNull();

      expect(await runner.startTriageIn('job-1', other)).toMatch(/no longer waiting/);
      expect(jobs()).toHaveLength(2);
    });

    it('Not now drops the card and starts nothing; the repo can no longer be chosen', async () => {
      writeRepos([], []);
      const runner = await startRunner({ understand: [verdict(GOOD)] }, { exec: twg().exec });
      await addTriage(runner);
      await until('the card', () => jobOf().waiting?.kind === 'triage-repo');
      expect(runner.dispatch('job-1', { type: 'TriageRepoLater' })).toBeNull();
      expect(jobOf().waiting).toBeNull();
      expect(await runner.startTriageIn('job-1', repo)).toMatch(/no longer waiting/);
      expect(jobs()).toHaveLength(1);
    });
  });

  it('a bulk triage ends with no second job and no card, whatever repo serves the product', async () => {
    writeRepos(['Prod'], []);
    const runner = await startRunner({ understand: [verdict(GOOD)] }, { exec: twg().exec, ticketProduct: async () => 'Prod' });
    await runner.add({ id: 'job-1', request: 'Triage ND-7', kind: 'triage', ticketKey: 'ND-7', repoPath: '', baseBranch: '', bulk: true });
    await until('the triage to end', () => jobOf().stage === 'done');
    await sleep(400);
    expect(jobs()).toHaveLength(1);
    expect(jobOf().waiting).toBeNull();
    expect(jobOf().handedOn ?? null).toBeNull();
    expect(jobOf().jiraWrites).toEqual([]);
    expect(jobOf().bulk).toBe(true);
  });

  it('an approved bulk code fix starts one ticket job, once: a second approval, a replay and a restart add no other; corrected away it starts none', async () => {
    writeRepos(['Prod'], []);
    const runner = await startRunner({ understand: [verdict(GOOD), verdict(GOOD), BRIEF('no')] }, { exec: twg().exec, ticketProduct: async () => 'Prod' });
    await runner.add({ id: 'job-1', request: 'Triage ND-7', kind: 'triage', ticketKey: 'ND-7', repoPath: '', baseBranch: '', bulk: true });
    await until('the triage to end', () => jobOf().stage === 'done');
    await sleep(300);
    // Not approved yet: nothing started.
    expect(jobs().filter((j) => j.kind === 'ticket')).toHaveLength(0);

    expect(runner.dispatch('job-1', { type: 'TriageVerdictApproved', by: 'Nick Ward' })).toBeNull();
    await until('the ticket job', () => ticketJob() !== undefined);
    await until('handedOn', () => jobOf().handedOn != null);
    const ticket = ticketJob() as Job;
    expect(ticket).toMatchObject({ kind: 'ticket', ticketKey: 'ND-7', baseBranch: 'main' });
    expect(ticket.repoPath.replace(/\\/g, '/')).toBe(repo.replace(/\\/g, '/'));
    expect(ticket.request).toContain('Hand it to the dev team.');
    expect(jobOf().handedOn).toEqual({ jobId: ticket.id, repoName: 'scratch' });
    expect(jobOf().waiting).toBeNull();
    // The verdict's Jira card is its own, apart from the ticket job's claim cards, and is not yet written.
    expect(jobOf().jiraWrites.map((w) => w.id)).toEqual(['verdict-1']);
    expect(jobOf().jiraWrites[0]?.state).toBe('proposed');

    // A second approval is refused, and a restart (which looks for a bulk code fix to carry on) adds nothing.
    expect(runner.dispatch('job-1', { type: 'TriageVerdictApproved', by: 'Nick Ward' })).toMatch(/already been approved/);
    runner.stop();
    await startRunner({ understand: [verdict(GOOD)] }, { exec: twg().exec, ticketProduct: async () => 'Prod' });
    await sleep(500);
    expect(jobs().filter((j) => j.kind === 'ticket')).toHaveLength(1);
    expect(jobOf().handedOn?.jobId).toBe(ticket.id);
  });

  it('a bulk code fix corrected to a reply when approved starts no ticket job', async () => {
    writeRepos(['Prod'], []);
    const runner = await startRunner({ understand: [verdict(GOOD)] }, { exec: twg().exec, ticketProduct: async () => 'Prod' });
    await runner.add({ id: 'job-1', request: 'Triage ND-7', kind: 'triage', ticketKey: 'ND-7', repoPath: '', baseBranch: '', bulk: true });
    await until('the triage to end', () => jobOf().stage === 'done');
    expect(runner.dispatch('job-1', { type: 'TriageVerdictApproved', by: 'Nick Ward', correction: { verdict: 'reply', nextStep: 'Reply instead.' } })).toBeNull();
    await sleep(500);
    expect(jobs().filter((j) => j.kind === 'ticket')).toHaveLength(0);
    expect(jobOf().waiting).toBeNull();
    expect(jobOf().handedOn ?? null).toBeNull();
    expect(jobOf().triageReview).toMatchObject({ by: 'Nick Ward', original: { verdict: 'code-fix', nextStep: 'Hand it to the dev team.' } });
    expect(jobOf().outcome).toMatchObject({ verdict: { verdict: 'reply', nextStep: 'Reply instead.' } });
  });

  it('a restart repeats nothing: a handed-on triage adds no job, and one waiting on the card raises no second', async () => {
    writeRepos(['Prod'], []);
    const runner = await startRunner({ understand: [verdict(GOOD), BRIEF('no')] }, { exec: twg().exec, ticketProduct: async () => 'Prod' });
    await addTriage(runner);
    await until('handed on', () => jobOf().handedOn != null);
    runner.stop();
    const again = await startRunner({ understand: [verdict(GOOD), BRIEF('no')] }, { exec: twg().exec, ticketProduct: async () => 'Prod' });
    await sleep(500);
    expect(jobs().filter((j) => j.kind === 'ticket')).toHaveLength(1);
    expect(jobOf().handedOn?.repoName).toBe('scratch');
    await expect(again.startTriageIn('job-1', repo)).resolves.toMatch(/no longer waiting/);

    // The card survives a restart as it was, and nothing starts or asks again.
    writeRepos([], []);
    const asking = await startRunner({ understand: [verdict(GOOD)] }, { exec: twg().exec });
    await asking.add({ id: 'job-2', request: 'Triage ND-8', kind: 'triage', ticketKey: 'ND-8', repoPath: '', baseBranch: '' });
    const waiting = () => (stores[stores.length - 1] as Store).getJob('job-2')?.waiting?.kind === 'triage-repo';
    await until('the card for job-2', waiting);
    asking.stop();
    await startRunner({ understand: [verdict(GOOD)] }, { exec: twg().exec });
    await sleep(500);
    expect(waiting()).toBe(true);
    expect(jobs().filter((j) => j.ticketKey === 'ND-8' && j.kind === 'ticket')).toHaveLength(0);
  });
});

/** What the job screen says for a carried-on triage (the board's own helper), kept here so the runner test reads end to end. */
const triageViewOfCarried = (job: Job): string | null => triageViewOf(job)?.carriedOn ?? null;
