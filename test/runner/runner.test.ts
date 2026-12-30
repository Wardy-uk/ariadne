// The runner end to end, against a scratch git repo, with a fake `claude` (fake-claude.mjs) in place of the real one.

import { execFileSync } from '../helpers/proc.mjs';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deployFailedLine, deployStatus, waitItems, waitLabel } from '../../src/app/board.js';
import { type Deploy, type Job, type Wait, createJob, deployQuestion, waitsOnYou } from '../../src/core/job.js';
import { OPENING_PR_REFUSAL, STOPPED_FOR_RESTART, describeWait } from '../../src/core/machine.js';
import { deployLogOf } from '../../src/runner/deploy.js';
import { type Exec, exec as realExec } from '../../src/runner/exec.js';
import { SHOWN_HANDOVER } from '../../src/runner/handover.js';
import { processImage } from '../../src/runner/processes.js';
import { absoluteRulePath } from '../../src/runner/permissions.js';
import { Projects } from '../../src/runner/projects.js';
import { METHOD_DIR } from '../../src/runner/prompts.js';
import { Runner, type RunnerOptions } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';
import { itemTitle } from '../../src/core/title.js';
import { VERDICT_TIMEOUT_MS } from '../../src/runner/verdict.js';

// Each step spawns node a few times (auth check, fake claude, git, taskkill): slow on Windows, so allow more than 5s. A busy hosted runner (the
// release runs the whole suite on one) has taken a test of a few seconds past 30s, so allow well beyond that.
vi.setConfig({ testTimeout: 90_000 });

const FAKE = resolve('test/runner/fake-claude.mjs');
const HOOK = resolve('hook/permission-request.mjs');
const SAFE_REMOVE = resolve('test/runner/fake-safe-remove.mjs');

let root: string;
let repo: string;
/** The trunk's commit on origin. The local checkout is on a feature branch ahead of it, which no job may start from. */
let trunkCommit: string;
let state: string;
let stores: Store[];
let runners: Runner[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-test-'));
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
  trunkCommit = git('rev-parse', 'HEAD').toString().trim();
  git('checkout', '-q', '-b', 'local-feature');
  writeFileSync(join(repo, 'local.txt'), 'not on trunk\n');
  git('add', '.');
  git('commit', '-q', '-m', 'local work');
  stores = [];
  runners = [];
});

afterEach(() => {
  for (const r of runners) r.stop();
  for (const s of stores) s.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

type Script = Record<string, object[]>;

async function startRunner(script: Script, extra: Partial<RunnerOptions> & { env?: NodeJS.ProcessEnv } = {}): Promise<Runner> {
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
    env: { ...process.env, FAKE_STATE: state, FAKE_SCRIPT: JSON.stringify(script), ...extra.env },
  });
  runners.push(runner);
  await runner.start();
  return runner;
}

function jobOf(): Job {
  const store = stores[stores.length - 1] as Store;
  return store.getJob('job-1') as Job;
}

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
  prompt: string;
  pluginDir: string | null;
  apiKeyInEnv: boolean;
  jobSession: string | null;
  argv: string[];
  cwd: string;
  handover: string[];
  settings: string;
  addDir?: boolean;
  decision?: { behavior: string };
  /** `--model` and `--effort` on the run's command line. */
  model: string | null;
  effort: string | null;
  /** update only: a merge was in progress when the session started, and the files git called unmerged. */
  mergeHead?: boolean;
  unmerged?: string[];
}

function logLines(): (LoggedRun & { message?: string })[] {
  const file = join(state, 'runs.log');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as LoggedRun);
}
/** The runs and their approval decisions. */
const logged = (): LoggedRun[] => logLines().filter((l) => l.message === undefined);
/** The card's messages each run took in. */
const messagesTaken = (step: string): string[] => logLines().flatMap((l) => (l.step === step && l.message !== undefined ? [l.message] : []));
const runsOf = (step: string) => logged().filter((r) => r.step === step && r.decision === undefined);

const DONE_WHEN = { '.work-loop/done-when.md': 'greet.txt says hello.\n' };
const BRIEF = { '.work-loop/brief.md': '# Brief\n\n**Visible change:** yes\n', ...DONE_WHEN };
const BRIEF_NO = { '.work-loop/brief.md': 'Visible change: no', ...DONE_WHEN };
const PLAN = { '.work-loop/plan.md': '# Plan\n' };
const findings = (open: number) => ({ '.work-loop/findings.md': `1. Something (open)\n\nOpen findings: ${open}\n` });

const addJob = (r: Runner, baseBranch?: string) =>
  r.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo, ...(baseBranch ? { baseBranch } : {}) });
const settingsOf = (run: LoggedRun | undefined) =>
  JSON.parse(readFileSync(run?.settings ?? '', 'utf8')) as { permissions: { allow: string[]; ask: string[]; deny: string[] } };
const workspaceOf = () => (stores[stores.length - 1] as Store).getWorkspace('job-1');

describe('a job through every step', () => {
  it('asks, waits for the plan, takes an approval, fixes a finding, and reaches the PR gate', async () => {
    const runner = await startRunner(
      {
        understand: [{ ask: 'Which file should greet?' }, { write: BRIEF }],
        plan: [{ write: PLAN }],
        build: [{ permission: { tool: 'Bash', input: { command: 'npm test' } }, write: { 'greet.txt': 'hello' } }],
        review: [{ write: findings(1) }],
        fix: [{ write: { 'greet.txt': 'hello, world' } }],
        recheck: [{ write: findings(0) }],
      },
      { env: { ANTHROPIC_API_KEY: 'must-not-pass' } },
    );
    await addJob(runner);

    await until('the question', () => jobOf().waiting?.kind === 'question');
    expect(jobOf().waiting).toEqual({ kind: 'question', text: 'Which file should greet?' });
    expect(runner.dispatch('job-1', { type: 'QuestionAnswered', answer: 'greet.txt' })).toBeNull();

    await until('the plan gate', () => jobOf().waiting?.kind === 'approve-plan');
    expect(runner.dispatch('job-1', { type: 'PlanApproved' })).toBeNull();

    await until('the approval card', () => jobOf().approvals.length === 1);
    const approval = jobOf().approvals[0];
    expect(approval?.summary).toBe('Bash: npm test');
    expect(runner.answerApproval(approval?.id ?? '', true)).toBeNull();

    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(jobOf().stage).toBe('pr');

    const [ask, answered] = runsOf('understand');
    expect(answered?.resume).toBe(true);
    expect(answered?.sessionId).toBe(ask?.sessionId);
    expect(answered?.prompt).toContain("You asked Nick:\nWhich file should greet?\n\nNick's answer:\ngreet.txt");
    // The author session carries on into the plan; fix and the reviewers start fresh, never in the build's session.
    expect(runsOf('plan')[0]).toMatchObject({ resume: true, sessionId: ask?.sessionId });
    const build = runsOf('build')[0];
    expect(build?.resume).toBe(false);
    const fix = runsOf('fix')[0];
    expect(fix?.resume).toBe(false);
    expect(fix?.sessionId).not.toBe(build?.sessionId);
    expect(jobOf().sessions.builder).toBe(build?.sessionId);
    const reviewers = [runsOf('review')[0], runsOf('recheck')[0]];
    for (const r of reviewers) expect(r?.resume).toBe(false);
    expect(new Set([ask?.sessionId, build?.sessionId, fix?.sessionId, ...reviewers.map((r) => r?.sessionId)]).size).toBe(5);
    // Fix is briefed with what it needs: the findings, done-when, the plan (this job has one), the request and the diff.
    for (const part of ['.work-loop/findings.md', '.work-loop/done-when.md', '.work-loop/plan.md', 'The request: Add a greeting', `git diff ${trunkCommit}`]) {
      expect(fix?.prompt).toContain(part);
    }

    // Every run carries the app's model and effort: the defaults, as none are saved.
    expect(logged().filter((l) => l.decision === undefined).map((r) => [r.step, r.model, r.effort])).toEqual([
      ['understand', 'sonnet', 'medium'],
      ['understand', 'sonnet', 'medium'],
      ['plan', 'opus', 'high'],
      ['build', 'sonnet', 'high'],
      ['review', 'opus', 'high'],
      ['fix', 'sonnet', 'high'],
      ['recheck', 'sonnet', 'medium'],
    ]);

    // Every run loads the method plugin and starts with its step's skill.
    for (const r of logged().filter((l) => l.decision === undefined)) {
      expect(r.pluginDir).toBe(METHOD_DIR);
      expect(r.prompt.startsWith(`/work-loop:${r.step}
`)).toBe(true);
    }

    expect(logged().find((r) => r.decision)?.decision).toEqual({ behavior: 'allow' });
    expect(logged().every((r) => r.decision !== undefined || r.apiKeyInEnv === false)).toBe(true);
    // Every step runs marked as job-1's own session (so ctl and the MCP server from inside it are refused), with
    // --strict-mcp-config (no configured MCP server loads) and the ARIADNE server's tools disallowed.
    for (const r of logged().filter((l) => l.decision === undefined && l.argv)) {
      expect(r.jobSession).toBe('job-1');
      expect(r.argv).toContain('--strict-mcp-config');
      expect(r.argv[r.argv.indexOf('--disallowedTools') + 1]).toContain('mcp__ariadne__*');
      expect(r.argv).not.toContain('--mcp-config');
    }

    const runs = (stores[0] as Store).runsFor('job-1');
    expect(runs.map((r) => r.step)).toEqual(['understand', 'understand', 'plan', 'build', 'review', 'fix', 'recheck']);
    expect(runs.every((r) => r.apiKeySource === 'none' && r.endedAt !== null)).toBe(true);
    // Each run's record keeps the model and effort it started with, and the model claude said it ran on.
    expect(runs.map((r) => [r.model, r.effort, r.modelUsed])).toEqual(
      logged().filter((l) => l.decision === undefined).map((l) => [l.model, l.effort, `claude-${l.model}-5-5`]),
    );

    // The job started from origin's trunk, not from the feature branch checked out locally.
    expect(jobOf().baseBranch).toBe('main');
    expect(workspaceOf()?.baseCommit).toBe(trunkCommit);
    expect(existsSync(join(workspaceOf()?.worktree ?? '', 'local.txt'))).toBe(false);

    // Reviewers run in their own clean worktree of the branch: no brief or plan there, only what counts as fixed.
    const jobDir = resolve(workspaceOf()?.worktree ?? '');
    for (const r of reviewers) expect(resolve(r?.cwd ?? '')).toBe(`${jobDir}-review`);
    expect(runsOf('review')[0]?.handover).toEqual(['done-when.md']);
    expect(runsOf('recheck')[0]?.handover).toEqual(['done-when.md', 'findings.md']);
    expect(resolve(build?.cwd ?? '')).toBe(jobDir);
    // The reviewer's findings come back to the job, for the builder's fix.
    expect(readFileSync(join(jobDir, '.work-loop', 'findings.md'), 'utf8')).toContain('Open findings: 0');

    // Each step's own rules: every step but the reviewers may run commands, reviewers may not reach the job's folder.
    expect(settingsOf(build).permissions.allow).toContain('Bash');
    expect(settingsOf(build).permissions.ask).toContain('Bash(git push *)');
    expect(settingsOf(ask).permissions.allow).not.toContain('Bash');
    expect(settingsOf(ask).permissions.ask).toContain('Bash(twg *)');
    const reviewRules = settingsOf(runsOf('review')[0]).permissions;
    expect(reviewRules.allow).not.toContain('Bash');
    expect(reviewRules.deny.some((d) => d.startsWith('Read(//') && d.endsWith('/job-1/**)'))).toBe(true);
  });
});

describe('the base branch', () => {
  it('starts from the trunk set in repos.json', async () => {
    execFileSync('git', ['push', '-q', 'origin', 'local-feature:live'], { cwd: repo });
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [repo]: { trunk: 'live' } }));
    const runner = await startRunner({ understand: [{ sleepMs: 60_000 }] });
    await addJob(runner);
    expect(jobOf().baseBranch).toBe('live');
    await until('the worktree', () => workspaceOf() !== null);
    expect(existsSync(join(workspaceOf()?.worktree ?? '', 'local.txt'))).toBe(true);
  });

  it('moves the worktree to a fresh fetch of the new base when changed at the plan gate', async () => {
    execFileSync('git', ['push', '-q', 'origin', 'local-feature:live'], { cwd: repo });
    const liveCommit = execFileSync('git', ['rev-parse', 'local-feature'], { cwd: repo }).toString().trim();
    const runner = await startRunner({ understand: [{ write: BRIEF }], plan: [{ write: PLAN }] });
    await addJob(runner);
    await until('the plan gate', () => jobOf().waiting?.kind === 'approve-plan');
    expect(workspaceOf()?.baseCommit).toBe(trunkCommit);

    expect(runner.dispatch('job-1', { type: 'BaseChanged', branch: 'live' })).toBeNull();
    await until('the move', () => workspaceOf()?.baseBranch === 'live');
    const w = workspaceOf();
    expect(w?.baseCommit).toBe(liveCommit);
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: w?.worktree }).toString().trim()).toBe(liveCommit);
    expect(existsSync(join(w?.worktree ?? '', '.work-loop', 'plan.md'))).toBe(true);
  });

  it('goes back to the old base when the new one cannot be fetched', async () => {
    const runner = await startRunner({ understand: [{ write: BRIEF }], plan: [{ write: PLAN }] });
    await addJob(runner);
    await until('the plan gate', () => jobOf().waiting?.kind === 'approve-plan');
    expect(runner.dispatch('job-1', { type: 'BaseChanged', branch: 'no-such-branch' })).toBeNull();
    await until('the base back on main', () => jobOf().baseBranch === 'main');
    expect(workspaceOf()?.baseBranch).toBe('main');
  });
});

/** Writes this test repo's entry in repos.json. */
function repoSettings(config: object): void {
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [repo]: config }));
}

describe('restarting the app', () => {
  it('ends the step it left running, and resumes its session with the restart message', async () => {
    repoSettings({ askOnStartup: false });
    const script = {
      understand: [{ write: BRIEF_NO }],
      build: [{ sleepMs: 60_000 }, { write: { 'greet.txt': 'hello' } }],
      review: [{ write: findings(0) }],
    };
    const first = await startRunner(script);
    await addJob(first);
    await until('the build step running', () => (stores[0] as Store).runsFor('job-1').some((r) => r.step === 'build' && r.pid !== null));
    const orphan = (stores[0] as Store).runsFor('job-1').find((r) => r.step === 'build')?.pid as number;
    first.halt(); // as a crash: the build's process is left running

    expect(processImage(orphan)).not.toBeNull();
    await startRunner(script);
    await until('the left-behind build process to end', () => processImage(orphan) === null, 5000);

    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    const [crashed, resumed] = runsOf('build');
    expect(resumed).toMatchObject({ resume: true, sessionId: crashed?.sessionId });
    expect(resumed?.prompt).toContain('The app restarted while this step was running.');
    expect((stores[1] as Store).runsFor('job-1').filter((r) => r.step === 'build').map((r) => r.outcome)).toEqual([
      'interrupted',
      'finished',
    ]);
  });

  it('starts the session under the same id when it was never written', async () => {
    repoSettings({ askOnStartup: false });
    const script = { understand: [{ sleepMs: 60_000 }, { write: BRIEF_NO }] };
    const first = await startRunner(script);
    await addJob(first);
    await until('the understand session written', () => existsSync(join(state, 'sessions')));
    first.halt();
    rmSync(join(state, 'sessions'), { recursive: true }); // as if it crashed before the session's first write

    await startRunner({ ...script, build: [{ sleepMs: 60_000 }] });
    await until('the build step', () => jobOf().step === 'build');
    const [, failedResume, fresh] = runsOf('understand');
    expect(failedResume?.resume).toBe(true);
    expect(fresh).toMatchObject({ resume: false, sessionId: failedResume?.sessionId });
  });

  describe('in a repo that asks first', () => {
    const script = {
      understand: [{ write: BRIEF_NO }],
      build: [{ sleepMs: 60_000 }, { write: { 'greet.txt': 'hello' } }],
      review: [{ write: findings(0) }],
    };

    /** Crashes the app mid-build, then starts it again. Returns the build process the crash left running. */
    async function crashMidBuild(): Promise<{ second: Runner; orphan: number }> {
      repoSettings({ askOnStartup: true });
      const first = await startRunner(script);
      await addJob(first);
      await until('the build step running', () => (stores[0] as Store).runsFor('job-1').some((r) => r.step === 'build' && r.pid !== null));
      const orphan = (stores[0] as Store).runsFor('job-1').find((r) => r.step === 'build')?.pid as number;
      first.halt();
      const second = await startRunner(script);
      return { second, orphan };
    }

    it('waits with Resume and Cancel: no new run, no clean-up, and the worktree kept', async () => {
      const { second, orphan } = await crashMidBuild();
      expect(jobOf().stopped?.reason).toBe('Interrupted while build was running');
      expect(jobOf().running).toBe(false);
      await new Promise((r) => setTimeout(r, 500));
      expect(runsOf('build')).toHaveLength(1);
      expect(processImage(orphan)).not.toBeNull();
      expect(existsSync(workspaceOf()?.worktree ?? '')).toBe(true);
      expect((stores[1] as Store).runsFor('job-1').filter((r) => r.step === 'build').map((r) => r.outcome)).toEqual(['interrupted']);

      // Resume ends what the crash left running, then carries the same session on.
      expect(second.dispatch('job-1', { type: 'Resume' })).toBeNull();
      await until('the left-behind build process to end', () => processImage(orphan) === null, 5000);
      await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
      const [crashed, resumed] = runsOf('build');
      expect(resumed).toMatchObject({ resume: true, sessionId: crashed?.sessionId });
    });

    it('Cancel ends the job, the left-behind process and the worktree', async () => {
      const { second, orphan } = await crashMidBuild();
      const worktree = resolve(workspaceOf()?.worktree ?? '');
      expect(second.dispatch('job-1', { type: 'Cancel' })).toBeNull();
      await until('the left-behind build process to end', () => processImage(orphan) === null, 5000);
      expect(jobOf().stage).toBe('done');
      expect(runsOf('build')).toHaveLength(1);
      await until('the worktree removed', () => !existsSync(worktree));
    });
  });
});

describe('the trunk guard', () => {
  /** Real git against the local bare origin, which is called a GitHub remote; gh is faked. */
  const githubExec: Exec = async (file, args, opts) => {
    if (file === 'git' && args.join(' ') === 'remote get-url origin') return { code: 0, stdout: 'https://github.com/example/repo.git\n', stderr: '' };
    if (file === 'gh' && args[0] === 'pr' && args[1] === 'create') return { code: 0, stdout: 'https://github.com/example/repo/pull/1\n', stderr: '' };
    if (file === 'gh') return { code: 0, stdout: '[]', stderr: '' };
    return realExec(file, args, opts);
  };

  for (const protectTrunk of [true, false]) {
    it(`${protectTrunk ? 'denies' : 'asks for'} a trunk push in the steps, denies a PR merge either way, and the app still pushes its job branch, when protectTrunk is ${protectTrunk}`, async () => {
      repoSettings({ protectTrunk, askOnStartup: false });
      const runner = await startRunner(
        { understand: [{ write: BRIEF_NO }], build: [{ write: { 'greet.txt': 'hello' } }], review: [{ write: findings(0) }] },
        { exec: githubExec },
      );
      await addJob(runner);
      await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');

      const rules = settingsOf(runsOf('build')[0]).permissions;
      expect(rules.deny.includes('Bash(git push * main)')).toBe(protectTrunk);
      // Merging a PR is Nick's, through Merge in ARIADNE: no step may, in any repo.
      expect(rules.deny.includes('Bash(gh pr merge *)')).toBe(true);
      // Unprotected, the push still raises a card through `Bash(git push *)`, and other gh commands through `Bash(gh *)`.
      expect(rules.ask).toContain('Bash(gh *)');
      expect(rules.ask).toContain('Bash(git push *)');

      expect(runner.dispatch('job-1', { type: 'OpenPrApproved' })).toBeNull();
      await until('the PR', () => jobOf().prUrl !== null);
      expect(jobOf().prUrl).toBe('https://github.com/example/repo/pull/1');
      const branch = workspaceOf()?.branch ?? '';
      const heads = execFileSync('git', ['ls-remote', '--heads', join(root, 'origin.git'), branch]).toString();
      expect(heads).toContain(`refs/heads/${branch}`);
    });
  }
});

describe('Jira writes for a ticket job', () => {
  it('drafts the claim from the ticket, writes nothing until Nick approves, then writes each one he approves', async () => {
    // twg's own commands, as twg 1.5.0 has them. Only `update` writes here; every other call reads.
    const api: string[] = [];
    let assignee: { accountId: string } | null = null;
    const jiraExec: Exec = async (file, args, opts) => {
      if (file !== 'twg') return realExec(file, args, opts);
      const command = args.slice(0, args.findIndex((a) => a.startsWith('-'))).join(' ');
      api.push(command);
      if (command === 'user get') return { code: 0, stdout: JSON.stringify({ data: { accountId: 'acc-nick', name: 'Nick Ward' } }), stderr: '' };
      if (command === 'jira workitem update') assignee = { accountId: args[args.indexOf('--assignee') + 1] ?? '' };
      const issue = { key: 'ND-7', status: { name: 'To Do' }, assignee, issuelinks: [{ inwardIssue: { key: 'NT-9' } }] };
      return { code: 0, stdout: JSON.stringify({ data: command.startsWith('jira workitem get') ? [issue] : {} }), stderr: '' };
    };
    const runner = await startRunner({ understand: [{ sleepMs: 60_000 }] }, { exec: jiraExec });
    await runner.add({ id: 'job-1', request: 'Read ND-7, find the problem and fix it', kind: 'ticket', ticketKey: 'ND-7', repoPath: repo });

    await until('the claim drafted', () => jobOf().jiraWrites.some((w) => w.id === 'claim-1'));
    expect(jobOf().jiraWrites.map((w) => `${w.id} ${w.kind} ${w.ticket} ${w.state}`)).toEqual([
      'claim-1 assign ND-7 proposed',
      'claim-2 transition ND-7 proposed',
      'claim-3 internal-note NT-9 proposed',
      'claim-4 labs NT-9 proposed',
    ]);
    expect(api.filter((c) => c === 'jira workitem update')).toEqual([]);

    expect(runner.dispatch('job-1', { type: 'JiraWriteApproved', id: 'claim-1' })).toBeNull();
    await until('the assignment written', () => jobOf().jiraWrites[0]?.state === 'done');
    expect(api.filter((c) => c === 'jira workitem update')).toEqual(['jira workitem update']);
    expect(jobOf().jiraWrites[0]?.result).toBe('assigned, read back');
  });

  /** twg answering reads only, for ND-7 (To Do, one linked NT). */
  const readOnlyTwg: Exec = async (file, args, opts) => {
    if (file !== 'twg') return realExec(file, args, opts);
    const command = args.slice(0, args.findIndex((a) => a.startsWith('-'))).join(' ');
    if (command === 'user get') return { code: 0, stdout: JSON.stringify({ data: { accountId: 'acc-nick', name: 'Nick Ward' } }), stderr: '' };
    const issue = { key: 'ND-7', status: { name: 'To Do' }, assignee: null, issuelinks: [{ inwardIssue: { key: 'NT-9' } }] };
    return { code: 0, stdout: JSON.stringify({ data: command.startsWith('jira workitem get') ? [issue] : {} }), stderr: '' };
  };

  it('a part of a split ticket drafts the claim when no other part has a job, and none once another has (done-when 5)', async () => {
    const first = await startRunner({ understand: [{ sleepMs: 60_000 }] }, { exec: readOnlyTwg, ticketParts: () => [{ plannedId: 'B', jobId: null, state: 'waiting' }] });
    await first.add({ id: 'job-1', request: 'Read ND-7, part one', kind: 'ticket', ticketKey: 'ND-7', repoPath: repo });
    await until('the claim drafted', () => jobOf().jiraWrites.some((w) => w.id === 'claim-1'));
    expect(jobOf().jiraWrites.map((w) => w.id)).toEqual(['claim-1', 'claim-2', 'claim-3', 'claim-4']);
  });

  it('the later part drafts no claim and is not held for one', async () => {
    const second = await startRunner({ understand: [{ sleepMs: 60_000 }] }, { exec: readOnlyTwg, ticketParts: () => [{ plannedId: 'A', jobId: 'job-0', state: 'running' }] });
    await second.add({ id: 'job-1', request: 'Read ND-7, part two', kind: 'ticket', ticketKey: 'ND-7', repoPath: repo });
    // The claim read ends with nothing to write: no card, no claim writes, and nothing waits on Nick.
    await until('the claim read ended', () => !jobOf().jiraWrites.some((w) => w.state === 'writing') && jobOf().running);
    expect(jobOf().jiraWrites).toEqual([]);
    expect(jobOf().waiting).toBeNull();
    expect(waitsOnYou(jobOf())).toBe(false);
  });

  it("refuses to write while twg's account isn't confirmed, saying why, and writes once it is (done-when 11)", async () => {
    const api: string[] = [];
    const jiraExec: Exec = async (file, args, opts) => {
      if (file !== 'twg') return realExec(file, args, opts);
      const command = args.slice(0, args.findIndex((a) => a.startsWith('-'))).join(' ');
      api.push(command);
      if (command === 'user get') return { code: 0, stdout: JSON.stringify({ data: { accountId: 'acc-nick', name: 'Nick Ward' } }), stderr: '' };
      const issue = { key: 'ND-7', status: { name: 'To Do' }, assignee: api.includes('jira workitem update') ? { accountId: 'acc-nick' } : null, issuelinks: [] };
      return { code: 0, stdout: JSON.stringify({ data: command.startsWith('jira workitem get') ? [issue] : {} }), stderr: '' };
    };
    const why = "Waiting for you to confirm twg's account on Setup";
    let hold: string | null = why;
    const runner = await startRunner({ understand: [{ sleepMs: 60_000 }] }, { exec: jiraExec, jiraAccountHold: () => hold });
    await runner.add({ id: 'job-1', request: 'Read ND-7, find the problem and fix it', kind: 'ticket', ticketKey: 'ND-7', repoPath: repo });

    // The read the writes are drafted from still runs.
    await until('the claim drafted', () => jobOf().jiraWrites.some((w) => w.id === 'claim-1'));
    expect(runner.dispatch('job-1', { type: 'JiraWriteApproved', id: 'claim-1' })).toBe(why);
    await new Promise((r) => setTimeout(r, 200));
    expect(api.filter((c) => c === 'jira workitem update' || c === 'jira workitem transition' || c === 'jira workitem comment create')).toEqual([]);
    expect(jobOf().jiraWrites[0]?.state).toBe('proposed');

    hold = null;
    runner.jiraAccountChanged();
    expect(runner.dispatch('job-1', { type: 'JiraWriteApproved', id: 'claim-1' })).toBeNull();
    await until('the assignment written', () => jobOf().jiraWrites[0]?.state === 'done');
    expect(api.filter((c) => c === 'jira workitem update')).toEqual(['jira workitem update']);
  });
});

describe('only on the claude.ai login', () => {
  it('stops the card when a run reports an API key', async () => {
    const runner = await startRunner({}, { env: { FAKE_KEY_SOURCE: 'ANTHROPIC_API_KEY' } });
    await addJob(runner);
    await until('the card to stop', () => jobOf().stopped !== null);
    expect(jobOf().stopped?.reason).toContain('apiKeySource "ANTHROPIC_API_KEY"');
  });

  it('runs no step when claude is not signed in with claude.ai', async () => {
    const runner = await startRunner({}, { env: { FAKE_AUTH: 'console' } });
    await addJob(runner);
    await until('the card to stop', () => jobOf().stopped !== null);
    expect(jobOf().stopped?.reason).toContain('not a claude.ai subscription');
    expect(logged()).toEqual([]);
  });
});

describe('the method plugin', () => {
  it('stops the card when the run did not load it', async () => {
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }] }, { env: { FAKE_NO_PLUGIN: '1' } });
    await addJob(runner);
    await until('the card to stop', () => jobOf().stopped !== null);
    expect(jobOf().stopped?.reason).toContain(`the method plugin did not load from ${METHOD_DIR}: inline[0]: Path not found`);
  });

  it("gives reviewers the repo's commands from repos.json, and tells every step what they are", async () => {
    mkdirSync(join(root, 'data'), { recursive: true });
    const commands = { test: 'bash quick-test.sh <base>..HEAD', testFile: 'node run-tests.js', lint: 'npm run lint' };
    writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [repo]: { commands } }));
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ write: { 'greet.txt': 'hello' } }], review: [{ sleepMs: 60_000 }] });
    await addJob(runner);
    await until('the review', () => runsOf('review').length === 1);
    // <base> is the job's base commit, in the rules and in every prompt.
    const test = `bash quick-test.sh ${trunkCommit}..HEAD`;
    const rules = settingsOf(runsOf('review')[0]).permissions;
    expect(rules.allow).toEqual(
      expect.arrayContaining([`Bash(${test})`, `Bash(${test} *)`, 'Bash(node run-tests.js *)', 'Bash(npm run lint)', 'Bash(npm run lint *)']),
    );
    expect(rules.allow).not.toContain('Bash');
    expect(runsOf('build')[0]?.prompt).toContain(`test: \`${test}\`; testFile: \`node run-tests.js\`; lint: \`npm run lint\``);
  });
});

describe('worktrees', () => {
  const lines = (file: string): string[] =>
    existsSync(join(state, file)) ? readFileSync(join(state, file), 'utf8').trim().split(/\r?\n/) : [];

  it("runs the repo's setup in every new worktree, and replaces the reviewer's only through safe-remove", async () => {
    // The setup line holds quotes, as a real one might, to show cmd gets it as written.
    writeFileSync(
      join(root, 'setup.mjs'),
      "import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.FAKE_STATE + '/setup.log', process.cwd() + '\\n');\n",
    );
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [repo]: { setup: `node "${join(root, 'setup.mjs')}"` } }));
    const runner = await startRunner({
      understand: [{ write: BRIEF_NO }],
      build: [{ write: { 'greet.txt': 'hello' } }],
      review: [{ write: { ...findings(1), 'reviewer.test.js': 'a test only the reviewer wrote' } }],
      fix: [{ write: { 'greet.txt': 'hello, world' } }],
      recheck: [{ write: findings(0) }],
    });
    await addJob(runner);
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');

    const jobDir = resolve(workspaceOf()?.worktree ?? '');
    const reviewDir = `${jobDir}-review`;
    expect(lines('setup.log').map((l) => resolve(l))).toEqual([jobDir, reviewDir, reviewDir]);
    // Each finished review's copy is thrown away through safe-remove, never rm or git clean; the recheck gets a new one.
    expect(lines('removes.log').map((l) => JSON.parse(l) as string[])).toEqual([
      [reviewDir, '--worktree', '--force'],
      [reviewDir, '--worktree', '--force'],
    ]);
    expect(existsSync(reviewDir)).toBe(false);
    expect(readFileSync(join(jobDir, '.work-loop', 'findings.md'), 'utf8')).toContain('Open findings: 0');
    expect(runsOf('recheck')[0]?.handover).toEqual(['done-when.md', 'findings.md']);
  });

  it('stops the card with the reason when the setup fails', async () => {
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [repo]: { setup: 'node -e "process.exit(3)"' } }));
    const runner = await startRunner({});
    await addJob(runner);
    await until('the card to stop', () => jobOf().stopped !== null);
    expect(jobOf().stopped?.reason).toContain(`the repo's setup (node -e "process.exit(3)") failed`);
    expect(logged()).toEqual([]);
  });
});

describe('holding a job before a step (dev only)', () => {
  it('holds the review until released, so a check can commit to the branch the reviewer then sees', async () => {
    const notes: string[] = [];
    const runner = await startRunner(
      // The review asks, so its copy stays for the test to look in: a finished review's copy is thrown away.
      { understand: [{ write: BRIEF_NO }], build: [{ write: { 'greet.txt': 'hello' } }], review: [{ ask: 'Was bug.js meant?' }] },
      { notify: (_id, text) => notes.push(text) },
    );
    await addJob(runner);
    expect(runner.hold('job-1', 'review')).toBeNull();
    await until('the hold', () => notes.some((n) => n.startsWith('held before review')));
    expect(runsOf('review')).toEqual([]);

    const jobDir = workspaceOf()?.worktree ?? '';
    writeFileSync(join(jobDir, 'bug.js'), 'planted\n');
    execFileSync('git', ['add', 'bug.js'], { cwd: jobDir });
    execFileSync('git', ['commit', '-q', '-m', 'plant'], { cwd: jobDir });
    expect(runner.release('job-1')).toBeNull();

    await until('the review question', () => jobOf().waiting?.kind === 'question');
    expect(readFileSync(join(`${jobDir}-review`, 'bug.js'), 'utf8')).toMatch(/^planted\r?\n$/);
    expect(runner.release('job-1')).toBe('no hold on job-1');
  });
});

describe("the card's message box", () => {
  it('sends a message into the running step, which takes it in before it ends', async () => {
    const said: string[] = [];
    const runner = await startRunner(
      { understand: [{ write: BRIEF_NO }], build: [{ sleepMs: 1500 }] },
      { notify: (_id, text) => said.push(text) },
    );
    expect(runner.sendMessage('job-1', 'hello')).toContain('no job');
    await addJob(runner);
    await until('the build running', () => jobOf().step === 'build' && runsOf('build').length === 1);
    expect(runner.sendMessage('job-1', 'Look at the import service instead')).toBeNull();
    await until('the build ending', () => !jobOf().running);
    expect(messagesTaken('build')).toEqual(['Look at the import service instead']);
    expect(said).toContain('the running step took your message in');
    // The step's run ended once it had taken the message in: stdin was closed, so claude exited.
    expect((stores[0] as Store).runsFor('job-1').find((r) => r.step === 'build')?.endedAt).not.toBeNull();
  });

  it('refuses a message when no step is running', async () => {
    const runner = await startRunner({ understand: [{ ask: 'Which file?' }] });
    await addJob(runner);
    await until('the question', () => jobOf().waiting?.kind === 'question');
    expect(runner.sendMessage('job-1', 'hi')).toContain('no step of this job is running');
    expect(runner.sendMessage('job-1', '  ')).toBe('the message is empty');
  });
});

describe("What's happening", () => {
  it("records each tool call of a running step with its time, tells the window, keeps the last 12, and forgets them once the step ends", async () => {
    const heard: string[] = [];
    const tools = Array.from({ length: 14 }, (_, i) => ({ name: 'Bash', input: { command: `echo ${i + 1}` } }));
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ tools, sleepMs: 2000 }] }, { onActivity: (id) => heard.push(id) });
    const from = new Date().toISOString();
    await addJob(runner);
    await until('the last tool call recorded', () => runner.activity()['job-1']?.calls.at(-1)?.text === 'Bash: echo 14');
    const to = new Date().toISOString();

    const seen = runner.activity()['job-1'];
    expect(seen?.calls.map((c) => c.text)).toEqual(tools.slice(2).map((t) => `Bash: ${t.input.command}`));
    for (const c of seen?.calls ?? []) expect(c.at >= from && c.at <= to).toBe(true);
    // The last call was the last event (the fake sleeps after it), so the last sign of life is its time.
    expect(seen?.lastEventAt).toBe(seen?.calls.at(-1)?.at);
    expect(heard.filter((id) => id === 'job-1').length).toBeGreaterThanOrEqual(14);

    await until('the build ending', () => !jobOf().running);
    expect(runner.activity()['job-1']).toBeUndefined();
  });

  it("keeps only the latest usage reading from the steps' own streams, with when it came in, and tells the window", async () => {
    const info = (session: number, week: number) => ({
      status: 'allowed',
      unifiedWindows: { five_hour: { utilization: session, resetsAt: 1797096000, status: 'allowed' }, seven_day: { utilization: week, resetsAt: 1797454800 } },
    });
    const heard: string[] = [];
    const runner = await startRunner(
      {
        understand: [{ rateLimit: info(0.1, 0.2), sleepMs: 1500, write: BRIEF_NO }],
        // A later reading replaces the first; one with no readable window after it changes nothing.
        build: [{ rateLimit: [info(0.89, 0.48), { status: 'allowed', unifiedWindows: {} }], sleepMs: 1500 }],
      },
      { onActivity: (id) => heard.push(id) },
    );
    expect(runner.usage()).toBeNull();
    const from = new Date().toISOString();
    await addJob(runner);

    await until('the first reading', () => runner.usage() !== null);
    expect(runner.usage()?.windows).toEqual([
      { key: 'five_hour', utilization: 0.1, resetsAt: 1797096000 },
      { key: 'seven_day', utilization: 0.2, resetsAt: 1797454800 },
    ]);
    await until('the build ending', () => runsOf('build').length === 1 && !jobOf().running);
    const reading = runner.usage();
    expect(reading?.windows.map((w) => w.utilization)).toEqual([0.89, 0.48]);
    expect(reading !== null && reading.at >= from && reading.at <= new Date().toISOString()).toBe(true);
    expect(heard).toContain('job-1');
    // A copy: changing it doesn't change the runner's.
    reading?.windows.splice(0);
    expect(runner.usage()?.windows).toHaveLength(2);
  });
});

describe('carrying a session on by hand', () => {
  it("gives the step's folder and session once no step runs, and the reviewer's own folder for a review", async () => {
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ write: { 'greet.txt': 'hi' } }], review: [{ ask: 'Is greet.txt meant to be empty?' }] });
    expect(runner.sessionPlace('job-1')).toContain('no job');
    await addJob(runner);
    await until('the review question', () => jobOf().waiting?.kind === 'question');
    const place = runner.sessionPlace('job-1');
    // On the model the review ran with (Opus, high by default), so carrying it on by hand doesn't change model.
    expect(place).toEqual({ folder: `${workspaceOf()?.worktree}-review`, sessionId: runsOf('review')[0]?.sessionId, model: { model: 'opus', effort: 'high' } });
  });

  it("gives the builder's session at the PR, not the reviewer's", async () => {
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ write: { 'greet.txt': 'hi' } }], review: [{ write: findings(0) }] });
    await addJob(runner);
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(runner.sessionPlace('job-1')).toEqual({ folder: workspaceOf()?.worktree, sessionId: runsOf('build')[0]?.sessionId, model: { model: 'sonnet', effort: 'high' } });
  });

  it("gives the builder's session once the recheck has ended and its copy is gone", async () => {
    const runner = await startRunner({
      understand: [{ write: BRIEF_NO }],
      build: [{ write: { 'greet.txt': 'hi' } }],
      review: [{ write: findings(1) }],
      fix: [{ write: { 'greet.txt': 'hi there' } }],
      recheck: [{ write: findings(1) }],
    });
    await addJob(runner);
    await until('findings left after the recheck', () => jobOf().waiting?.kind === 'findings-remain');
    expect(existsSync(`${workspaceOf()?.worktree}-review`)).toBe(false);
    expect(runner.sessionPlace('job-1')).toEqual({ folder: workspaceOf()?.worktree, sessionId: runsOf('build')[0]?.sessionId, model: { model: 'sonnet', effort: 'high' } });
  });

  it('records the claude each run used, found once when the app started', async () => {
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ write: { 'greet.txt': 'hi' } }], review: [{ write: findings(0) }] }, {
      claude: { file: process.execPath, args: [FAKE], version: '9.9.9' },
    });
    await addJob(runner);
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    const runs = (stores[0] as Store).runsFor('job-1');
    expect(runs.map((r) => [r.claudePath, r.claudeVersion])).toEqual(runs.map(() => [process.execPath, '9.9.9']));
  });
});

describe('ending a job early', () => {
  const removes = (): string[][] =>
    existsSync(join(state, 'removes.log')) ? readFileSync(join(state, 'removes.log'), 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l) as string[]) : [];

  it('Cancel stops the running step, removes the worktree through safe-remove, and keeps the record', async () => {
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ sleepMs: 60_000 }] });
    await addJob(runner);
    await until('the build running', () => jobOf().step === 'build' && runsOf('build').length === 1);
    const jobDir = resolve(workspaceOf()?.worktree ?? '');

    expect(runner.dispatch('job-1', { type: 'Cancel' })).toBeNull();
    await until('the worktree removed', () => !existsSync(jobDir));
    expect(removes()).toEqual([[jobDir, '--worktree', '--force']]);
    expect(jobOf()).toMatchObject({ stage: 'done', running: false, closed: { reason: 'cancelled by Nick' } });
    await until('the run recorded as cancelled', () => (stores[0] as Store).runsFor('job-1').some((r) => r.outcome === 'cancelled'));
    expect(runner.sessionPlace('job-1')).toContain('the job ended (cancelled by Nick)');
  });

  it('understand ends the job through stop.md, and nothing is built', async () => {
    const runner = await startRunner({ understand: [{ write: { '.work-loop/stop.md': 'ND-905 is about the members hub, not this repo.\n' } }] });
    await addJob(runner);
    await until('the job to end', () => jobOf().closed !== null);
    expect(jobOf().closed?.reason).toBe('understand stopped it: ND-905 is about the members hub, not this repo.');
    await until('the worktree removed', () => removes().length === 1);
    expect(runsOf('build')).toEqual([]);
  });
});

describe('friction notes (check 5)', () => {
  const FRICTION = '.work-loop/friction.md';

  it("keeps each step's note on the job as it ends (a reviewer's from its own copy), removes the file, and hands a cancelled job's notes to onJobEnded once", async () => {
    const ended: Job[] = [];
    const runner = await startRunner(
      {
        understand: [{ write: { ...BRIEF_NO, [FRICTION]: 'none\n' } }],
        build: [{ write: { 'greet.txt': 'hello', [FRICTION]: 'kept hitting a card for npm run build\n' } }],
        review: [{ write: { ...findings(0), [FRICTION]: 'done-when.md named no test file\n' } }],
      },
      { onJobEnded: (job) => ended.push(job) },
    );
    await addJob(runner);
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(jobOf().friction).toEqual([
      { step: 'understand', note: 'none' },
      { step: 'build', note: 'kept hitting a card for npm run build' },
      { step: 'review', note: 'done-when.md named no test file' },
    ]);
    const jobDir = resolve(workspaceOf()?.worktree ?? '');
    // Read and removed, so a resumed step's next note isn't the same one counted twice.
    expect(existsSync(join(jobDir, FRICTION))).toBe(false);
    expect(ended).toEqual([]);

    // Cancelled: the worktree goes at once, but the notes were kept on the job as each step ended.
    expect(runner.dispatch('job-1', { type: 'Cancel' })).toBeNull();
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ id: 'job-1', stage: 'done', closed: { reason: 'cancelled by Nick' } });
    expect(ended[0]?.friction?.map((f) => f.step)).toEqual(['understand', 'build', 'review']);
    // Moves inside Done (Clear) don't call it again.
    expect(runner.dispatch('job-1', { type: 'Clear' })).toBeNull();
    expect(ended).toHaveLength(1);
    // Cancel's removal and Clear's (which waits for it) both end before the store closes.
    const removing = (runner as unknown as { removing: Map<string, unknown> }).removing;
    await until('both removals ended', () => !existsSync(jobDir) && removing.size === 0);
  });

  it('keeps no note for a step that wrote none', async () => {
    const runner = await startRunner({ understand: [{ write: { '.work-loop/stop.md': 'not this repo\n' } }] });
    await addJob(runner);
    await until('the job to end', () => jobOf().closed !== null);
    expect(jobOf().friction ?? []).toEqual([]);
    await until('the worktree removed', () => existsSync(join(state, 'removes.log')));
  });
});

describe('clearing done jobs', () => {
  const removes = (): string[][] =>
    existsSync(join(state, 'removes.log')) ? readFileSync(join(state, 'removes.log'), 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l) as string[]) : [];
  const DAY = 24 * 60 * 60 * 1000;

  /** Takes job-1 through review to the PR gate, then records its PR as opened and merged (the PR itself is gh's). */
  async function mergedJob(runner: Runner): Promise<void> {
    await addJob(runner);
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    const store = stores[stores.length - 1] as Store;
    store.saveJob({ ...jobOf(), step: null, waiting: null, prUrl: 'https://example/pr/1' });
    expect(runner.dispatch('job-1', { type: 'PrMerged' })).toBeNull();
    expect(jobOf().stage).toBe('done');
  }

  it("Clear removes a merged job's worktree and its reviewer's copy through safe-remove, and keeps the record", async () => {
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ write: { 'greet.txt': 'hello' } }], review: [{ write: findings(0) }] });
    await mergedJob(runner);
    const jobDir = resolve(workspaceOf()?.worktree ?? '');
    expect(existsSync(jobDir)).toBe(true);
    // A reviewer's copy left behind (a review that stopped), on the job's branch beside its worktree.
    execFileSync('git', ['worktree', 'add', '-q', '--detach', `${jobDir}-review`], { cwd: repo });
    const before = removes().length;

    expect(runner.dispatch('job-1', { type: 'Clear' })).toBeNull();
    await runner.settled('job-1');
    expect(existsSync(jobDir)).toBe(false);
    expect(existsSync(`${jobDir}-review`)).toBe(false);
    expect(removes().slice(before)).toEqual([
      [`${jobDir}-review`, '--worktree', '--force'],
      [jobDir, '--worktree', '--force'],
    ]);
    expect(jobOf()).toMatchObject({ stage: 'done', prUrl: 'https://example/pr/1', closed: null, cleared: { auto: false } });
    expect((stores[0] as Store).runsFor('job-1').map((r) => r.step)).toEqual(['understand', 'build', 'review']);

    // Cleared once: a second Clear changes nothing and removes nothing.
    expect(runner.dispatch('job-1', { type: 'Clear' })).toBe('it is already cleared');
    await runner.settled('job-1');
    expect(removes().length).toBe(before + 2);
  });

  it('a cancelled job, its worktree already removed, clears with nothing more to remove', async () => {
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ sleepMs: 60_000 }] });
    await addJob(runner);
    await until('the build running', () => jobOf().step === 'build' && runsOf('build').length === 1);
    expect(runner.dispatch('job-1', { type: 'Cancel' })).toBeNull();
    await runner.settled('job-1');
    expect(removes().length).toBe(1);
    expect(runner.dispatch('job-1', { type: 'Clear' })).toBeNull();
    await runner.settled('job-1');
    expect(removes().length).toBe(1);
    expect(jobOf().cleared).not.toBeNull();
  });

  it("an investigation's folder is its record: Clear leaves it", async () => {
    const runner = await startRunner({ understand: [{ write: { '.work-loop/stop.md': 'An automated report email, not code.' } }] });
    await runner.add({ id: 'job-1', request: 'Read ND-7, find the problem and fix it.', kind: 'investigate', ticketKey: 'ND-7', repoPath: '', baseBranch: '' });
    await until('the job to close', () => jobOf().closed !== null);
    await runner.settled('job-1');
    expect(runner.dispatch('job-1', { type: 'Clear' })).toBeNull();
    await runner.settled('job-1');
    expect(existsSync(join(runsOf('understand')[0]?.cwd ?? '', '.work-loop', 'stop.md'))).toBe(true);
    expect(removes()).toEqual([]);
  });

  it('at startup and then on its timer, clears done jobs more than 7 days in Done, marked automatic', async () => {
    const T = Date.parse('2026-12-01T09:00:00.000Z');
    const done = (id: string, daysAgo: number): Job => ({
      ...createJob({ id, request: `done ${id}`, kind: 'build', repoPath: repo, baseBranch: 'main' }, new Date(T - 30 * DAY).toISOString()),
      stage: 'done',
      stageSince: new Date(T - daysAgo * DAY).toISOString(),
    });
    const seed = new Store(join(root, 'jobs.sqlite'));
    seed.saveJob(done('old', 8));
    seed.saveJob(done('recent', 6));
    seed.saveJob({ ...done('open-pr', 30), closed: { reason: 'cancelled by Nick' }, prUrl: 'https://example/pr/2' });
    seed.close();

    let now = T;
    await startRunner({}, { now: () => new Date(now).toISOString(), autoClearEveryMs: 50 });
    const store = stores[0] as Store;
    expect(store.getJob('old')?.cleared).toEqual({ at: new Date(T).toISOString(), auto: true });
    expect(store.getJob('recent')?.cleared).toBeNull();
    expect(store.getJob('open-pr')?.cleared).toBeNull();

    // Two days on, the timer clears the one that has now been in Done 8 days. The open PR is never cleared by itself.
    now = T + 2 * DAY;
    await until('the timer to clear the recent job', () => store.getJob('recent')?.cleared !== null);
    expect(store.getJob('recent')?.cleared).toEqual({ at: new Date(now).toISOString(), auto: true });
    expect(store.getJob('open-pr')?.cleared).toBeNull();
    expect(store.allJobs().map((j) => j.id).sort()).toEqual(['old', 'open-pr', 'recent']);
  });
});

describe('approvals', () => {
  it('pauses the step as a question when an approval waits too long, then asks again on resume', async () => {
    const runner = await startRunner(
      {
        understand: [{ write: BRIEF_NO }],
        build: [{ permission: { tool: 'Bash', input: { command: 'rm -rf build' } } }, { sleepMs: 60_000 }],
      },
      { approvalTimeoutMs: 300 },
    );
    await addJob(runner);
    await until('the question', () => jobOf().waiting?.kind === 'question');
    const waiting = jobOf().waiting;
    expect(waiting?.kind === 'question' && waiting.text).toContain('Bash: rm -rf build');
    expect(jobOf().approvals).toEqual([]);

    expect(runner.dispatch('job-1', { type: 'QuestionAnswered', answer: 'go ahead' })).toBeNull();
    await until('the resumed build', () => runsOf('build').length === 2);
    expect(runsOf('build')[1]?.prompt).toContain("Nick's answer:\ngo ahead");
  });

  it('keeps every card after it is answered: the step, the command and the answer', async () => {
    const runner = await startRunner({
      understand: [{ write: BRIEF_NO }],
      build: [{ permission: { tool: 'Bash', input: { command: 'npm test' } }, write: { 'greet.txt': 'hello' } }],
      review: [{ write: findings(0) }],
    });
    await addJob(runner);
    await until('the approval', () => jobOf().approvals.length === 1);
    expect(runner.answerApproval(jobOf().approvals[0]?.id ?? '', true)).toBeNull();
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect((stores[0] as Store).approvalsFor('job-1')).toMatchObject([{ step: 'build', tool: 'Bash', summary: 'Bash: npm test', answer: 'allowed' }]);
  });

  const SAFE_LOCAL = 'VERDICT: SAFE_LOCAL\nWHY: it only touches the job copy.\nQUESTION: Let this job run it?\nYES: It runs.';

  it("runs what the check calls safe and local with no card, and logs each with the check's reason", async () => {
    // ND-615's and job-c2a323's cards for these were the ones Nick shouldn't have had to answer.
    const commands = [
      'rm -rf build',
      'WALL_REPORT=1 node backend/scripts/run-tests.js backend/services/floor-plan.test.js | tail -40',
      'npm run build 2>&1 | tail -5',
    ];
    const runner = await startRunner(
      {
        understand: [{ write: BRIEF_NO }],
        build: [{ permission: commands.map((command) => ({ tool: 'Bash', input: { command, description: 'Clear the old build' } })), write: { 'greet.txt': 'hello' } }],
        review: [{ write: findings(0) }],
      },
      { assessApprovals: true, env: { FAKE_VERDICT: SAFE_LOCAL } },
    );
    let cards = 0;
    await addJob(runner);
    await until('the PR gate', () => {
      cards = Math.max(cards, jobOf().approvals.length);
      return jobOf().waiting?.kind === 'open-pr';
    });
    expect(cards).toBe(0);
    expect(logged().flatMap((l) => (l.decision ? [l.decision.behavior] : []))).toEqual(['allow', 'allow', 'allow']);
    expect((stores[0] as Store).approvalsFor('job-1')).toMatchObject(
      commands.map((c) => ({ step: 'build', summary: `Bash: ${c}`, answer: 'ran without asking, because it only touches the job copy.' })),
    );
    const asked = readFileSync(join(state, 'verdicts.log'), 'utf8');
    expect(asked).toContain('Bash: rm -rf build');
    expect(asked).toContain('Clear the old build');
    expect(asked).toContain(`The step's folder: ${workspaceOf()?.worktree}`);
  });

  it("runs one of the repo's own commands with variables set before it with no card and no check", async () => {
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [repo]: { commands: { testFile: 'node backend/scripts/run-tests.js' } } }));
    const command = 'WALL_REPORT=1 node backend/scripts/run-tests.js backend/services/floor-plan.test.js';
    const runner = await startRunner({
      understand: [{ write: BRIEF_NO }],
      build: [{ permission: { tool: 'Bash', input: { command } }, write: { 'greet.txt': 'hello' } }],
      review: [{ write: findings(0) }],
    });
    await addJob(runner);
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect((stores[0] as Store).approvalsFor('job-1')).toMatchObject([
      { summary: `Bash: ${command}`, answer: 'ran without asking, because a repo command with variables set before it' },
    ]);
    expect(existsSync(join(state, 'verdicts.log'))).toBe(false);
  });

  it('still shows a card for a push, a PR merge, a Jira write, the internet and another machine, whatever the check says', async () => {
    const commands = ['git push origin main', 'gh pr merge 1', 'twg jira workitem update ND-1 --summary x', 'curl https://example.com', 'ssh pi5 echo hi'];
    const runner = await startRunner(
      {
        understand: [{ write: BRIEF_NO }],
        build: [{ permission: commands.map((command) => ({ tool: 'Bash', input: { command } })), write: { 'greet.txt': 'hello' } }],
        review: [{ write: findings(0) }],
      },
      { assessApprovals: true, env: { FAKE_VERDICT: SAFE_LOCAL } },
    );
    await addJob(runner);
    const reasons: string[] = [];
    for (const command of commands) {
      await until(`the card for ${command}`, () => jobOf().approvals[0]?.summary === `Bash: ${command}`);
      const card = jobOf().approvals[0];
      expect(card?.verdict).toMatchObject({ call: 'allow', local: true, question: 'Let this job run it?' });
      reasons.push(card?.reason ?? '');
      expect(runner.answerApproval(card?.id ?? '', false)).toBeNull();
    }
    expect(reasons).toEqual([
      'it would change the shared repo',
      'it would act on GitHub or Azure DevOps',
      'it would write to Jira or Confluence',
      'it would reach the internet',
      'it would reach another machine',
    ]);
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect((stores[0] as Store).approvalsFor('job-1').map((a) => a.answer)).toEqual(commands.map(() => 'denied'));
  });

  describe('read-only commands, the pause setting and the nudge', () => {
    const knownRepo = (): void => {
      mkdirSync(join(root, 'data'), { recursive: true });
      writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [repo]: {} }));
    };
    const noteTexts = (notes: [string, string][]): string[] => notes.map(([, text]) => text);

    it('lets each listed read-only command through with no card and no check, on the copy and on a known repo', async () => {
      knownRepo();
      const commands = [
        'wc -l README.md local.txt',
        'cat README.md',
        'head -n 3 README.md',
        'tail README.md',
        'ls',
        'git log --oneline -3',
        'git show HEAD',
        'git diff',
        'git status',
        'git blame README.md',
        'rg scratch',
        'grep -n scratch README.md',
        'winget show X',
        'winget search X',
        'winget list',
        'git log --oneline -3 | head -5',
        `git -C ${repo} log --oneline -3`,
        `wc -l ${repo}/README.md ${repo}/local.txt`,
      ];
      const runner = await startRunner(
        {
          understand: [{ write: BRIEF_NO }],
          build: [{ permission: commands.map((command) => ({ tool: 'Bash', input: { command } })), write: { 'greet.txt': 'hello' } }],
          review: [{ write: findings(0) }],
        },
        { assessApprovals: true, env: { FAKE_VERDICT: SAFE_LOCAL } },
      );
      let cards = 0;
      await addJob(runner);
      await until('the PR gate', () => {
        cards = Math.max(cards, jobOf().approvals.length);
        return jobOf().waiting?.kind === 'open-pr';
      });
      expect(cards).toBe(0);
      expect(logged().flatMap((l) => (l.decision ? [l.decision.behavior] : []))).toEqual(commands.map(() => 'allow'));
      expect((stores[0] as Store).approvalsFor('job-1')).toMatchObject(
        commands.map((c) => ({ summary: `Bash: ${c}`, answer: "ran without asking, because a read-only command on the job's copy or a known repo" })),
      );
      expect(existsSync(join(state, 'verdicts.log'))).toBe(false);
    });

    it('still raises a card for a path outside the copy and the known repos, a compound with an unlisted part, a redirection, an unlisted pipe, a substitution and winget install', async () => {
      knownRepo();
      const outside = join(root, 'outside', 'x.txt');
      const commands = [
        `cat ${outside}`,
        `git -C ${join(root, 'outside')} log`,
        'git log && rm -rf x',
        'ls; npm i',
        'cat README.md > out.txt',
        'ls >> x',
        'cat README.md | sh',
        'ls | xargs rm',
        'echo $(cat README.md)',
        'cat `ls`',
        'git -c core.pager=x log',
        'winget install X',
      ];
      const runner = await startRunner({
        understand: [{ write: BRIEF_NO }],
        build: [{ permission: commands.map((command) => ({ tool: 'Bash', input: { command } })), write: { 'greet.txt': 'hello' } }],
        review: [{ write: findings(0) }],
      });
      await addJob(runner);
      const reasons: string[] = [];
      for (const command of commands) {
        await until(`the card for ${command}`, () => jobOf().approvals[0]?.summary === `Bash: ${command}`);
        const card = jobOf().approvals[0];
        reasons.push(card?.reason ?? '');
        expect(runner.answerApproval(card?.id ?? '', false)).toBeNull();
      }
      expect(reasons[reasons.length - 1]).toBe('it would install software on your machine');
      await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
      expect((stores[0] as Store).approvalsFor('job-1').map((a) => a.answer)).toEqual(commands.map(() => 'denied'));
    });

    it("never gives an install as the why of a winget look-up, even when the check says allow and local", async () => {
      const commands = ['winget search x && npm test --silent; ls /somewhere/else', 'winget show X | cat /elsewhere/x', 'winget install X'];
      const runner = await startRunner(
        {
          understand: [{ write: BRIEF_NO }],
          build: [{ permission: commands.map((command) => ({ tool: 'Bash', input: { command } })), write: { 'greet.txt': 'hello' } }],
          review: [{ write: findings(0) }],
        },
        { assessApprovals: true, env: { FAKE_VERDICT: SAFE_LOCAL } },
      );
      await addJob(runner);
      const reasons: string[] = [];
      for (const command of commands) {
        await until(`the card for ${command}`, () => jobOf().approvals[0]?.summary === `Bash: ${command}`);
        const card = jobOf().approvals[0];
        expect(card?.verdict).toMatchObject({ call: 'allow', local: true });
        reasons.push(card?.reason ?? '');
        expect(runner.answerApproval(card?.id ?? '', false)).toBeNull();
      }
      // The look-up part never gives the install reason; a later part that goes outside the copy says so, as it is.
      expect(reasons).toEqual([
        "it would touch files outside the job's copy",
        "it would touch files outside the job's copy",
        'it would install software on your machine',
      ]);
    });

    it("writes the hook's time limit from the setting each step, so a change applies to the next step", async () => {
      const understandSettings = join(root, 'data', 'settings', 'job-1-understand.json');
      const buildSettings = join(root, 'data', 'settings', 'job-1-build.json');
      // The first step's settings are written before this file exists, the next step's after it does.
      const runner = await startRunner(
        { understand: [{ write: BRIEF_NO }], build: [{ write: { 'greet.txt': 'hello' } }], review: [{ write: findings(0) }] },
        { approvalTimeoutMs: () => (existsSync(understandSettings) ? 20 * 60_000 : 10 * 60_000) },
      );
      await addJob(runner);
      await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
      const limit = (file: string): number => (JSON.parse(readFileSync(file, 'utf8')) as { hooks: { PermissionRequest: { hooks: { timeout: number }[] }[] } }).hooks.PermissionRequest[0]?.hooks[0]?.timeout ?? 0;
      expect(limit(understandSettings)).toBe(Math.ceil((10 * 60_000 + VERDICT_TIMEOUT_MS) / 1000) + 60);
      expect(limit(buildSettings)).toBe(Math.ceil((20 * 60_000 + VERDICT_TIMEOUT_MS) / 1000) + 60);
    });

    it('keeps a fixed number working: the hook limit and the paused question', async () => {
      const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ write: { 'greet.txt': 'hello' } }], review: [{ write: findings(0) }] }, { approvalTimeoutMs: 90_000 });
      await addJob(runner);
      await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
      const file = join(root, 'data', 'settings', 'job-1-build.json');
      expect((JSON.parse(readFileSync(file, 'utf8')) as { hooks: { PermissionRequest: { hooks: { timeout: number }[] }[] } }).hooks.PermissionRequest[0]?.hooks[0]?.timeout).toBe(
        Math.ceil((90_000 + VERDICT_TIMEOUT_MS) / 1000) + 60,
      );
    });

    it('turns the nudge into one notification "<job>: a permission prompt pauses in 5 min", and no more', async () => {
      const notes: [string, string][] = [];
      // A wait of 5 minutes nudges at once; the card is then answered, so nothing waits the 5 minutes.
      const runner = await startRunner(
        {
          understand: [{ write: BRIEF_NO }],
          build: [{ permission: { tool: 'Bash', input: { command: 'npm test' } }, write: { 'greet.txt': 'hello' } }],
          review: [{ write: findings(0) }],
        },
        { approvalTimeoutMs: 5 * 60_000, notify: (id, text) => notes.push([id, text]) },
      );
      await addJob(runner);
      await until('the card', () => jobOf().approvals.length === 1);
      const nudge = `${itemTitle(jobOf())}: a permission prompt pauses in 5 min`;
      await until('the nudge', () => noteTexts(notes).includes(nudge));
      await new Promise((r) => setTimeout(r, 400));
      expect(noteTexts(notes).filter((t) => t === nudge)).toHaveLength(1);
      expect(notes.find(([, t]) => t === nudge)?.[0]).toBe('job-1');
      expect(runner.answerApproval(jobOf().approvals[0]?.id ?? '', true)).toBeNull();
      await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
      expect(noteTexts(notes).filter((t) => t.includes('a permission prompt pauses'))).toHaveLength(1);
    });

    it('does not nudge a wait of under 5 minutes, and the paused question names the setting and ends as before', async () => {
      const notes: [string, string][] = [];
      const runner = await startRunner(
        { understand: [{ write: BRIEF_NO }], build: [{ permission: { tool: 'Bash', input: { command: 'npm test' } } }, { sleepMs: 60_000 }] },
        { approvalTimeoutMs: 300, notify: (id, text) => notes.push([id, text]) },
      );
      await addJob(runner);
      await until('the question', () => jobOf().waiting?.kind === 'question');
      const waiting = jobOf().waiting;
      const text = waiting?.kind === 'question' ? waiting.text : '';
      expect(text).toContain("Change 'Pause a step after a permission prompt waits' in Options to change the wait.");
      expect(text).toContain('Bash: npm test');
      expect(text).toMatch(/^A permission prompt waited \d+ min with no answer, so the step was paused: /);
      expect(text.endsWith('Answer to carry on; the step will ask for it again.')).toBe(true);
      expect(noteTexts(notes).filter((t) => t.includes('a permission prompt pauses'))).toEqual([]);
    });
  });

  it('denies a prompt from a job with no step running', async () => {
    const runner = await startRunner({});
    const res = await fetch(`http://127.0.0.1:${runner.serverPort}/permission/nobody`, {
      method: 'POST',
      body: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }),
    });
    expect(await res.json()).toMatchObject({ behavior: 'deny' });
  });
});

describe('a PR that conflicts with its trunk', () => {
  const PR = 'https://github.com/example/repo/pull/1';
  const BRANCH = 'work-loop/job-1';
  let worktree: string;
  /** Every program the runner ran, as [file, ...args]. */
  let calls: string[][];
  beforeEach(() => {
    calls = [];
  });

  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd }).toString().trim();
  /** Origin's job branch holds origin's main: what makes the PR mergeable here. */
  const branchHasMain = (): boolean => {
    try {
      git(join(root, 'origin.git'), 'merge-base', '--is-ancestor', 'main', BRANCH);
      return true;
    } catch {
      return false;
    }
  };

  /**
   * Real git against the local bare origin, which is called a GitHub remote. `gh pr view` answers from origin itself
   * (CONFLICTING until the job's branch holds main), unless `mergeable` says otherwise; any other gh command fails the
   * read, as it would be a write.
   */
  const ghExec =
    (mergeable?: () => string | null): Exec =>
    async (file, args, opts) => {
      calls.push([file, ...args]);
      if (file === 'git' && args.join(' ') === 'remote get-url origin') return { code: 0, stdout: 'https://github.com/example/repo.git\n', stderr: '' };
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'view') {
        const state = mergeable?.() ?? (branchHasMain() ? 'MERGEABLE' : 'CONFLICTING');
        return { code: 0, stdout: JSON.stringify({ mergeable: state, mergeStateStatus: state === 'CONFLICTING' ? 'DIRTY' : 'UNKNOWN' }), stderr: '' };
      }
      if (file === 'gh') return { code: 1, stdout: '', stderr: `not a read: gh ${args.join(' ')}` };
      return realExec(file, args, opts);
    };
  const views = (): number => calls.filter((c) => c[0] === 'gh' && c[2] === 'view').length;
  const pushes = (): string[][] => calls.filter((c) => c[0] === 'git' && c[1] === 'push');
  const merges = (): string[][] => calls.filter((c) => c[0] === 'git' && c[1] === 'merge' && c[2] === '--no-ff');

  /**
   * job-1 at the PR: its branch adds greet.txt and mine.txt and is pushed. With `conflict`, main then gets its own
   * greet.txt (the same lines, so they conflict) and theirs.txt (main's side only). Returns main's commit on origin.
   */
  function prJob(conflict = true): string {
    worktree = join(root, 'data', 'work', 'jobs', 'job-1');
    mkdirSync(join(root, 'data', 'work', 'jobs'), { recursive: true });
    git(repo, 'worktree', 'add', '-q', '-b', BRANCH, worktree, trunkCommit);
    appendFileSync(join(repo, '.git', 'info', 'exclude'), '\n/.work-loop/\n');
    mkdirSync(join(worktree, '.work-loop'));
    writeFileSync(join(worktree, 'greet.txt'), 'hello\n');
    writeFileSync(join(worktree, 'mine.txt'), 'only on the job branch\n');
    git(worktree, 'add', '-A');
    git(worktree, 'commit', '-q', '-m', 'greet');
    git(worktree, 'push', '-q', 'origin', BRANCH);
    let main = trunkCommit;
    if (conflict) {
      const trunk = join(root, 'trunk');
      git(repo, 'worktree', 'add', '-q', trunk, 'main');
      writeFileSync(join(trunk, 'greet.txt'), 'hola\n');
      writeFileSync(join(trunk, 'theirs.txt'), 'only on main\n');
      git(trunk, 'add', '-A');
      git(trunk, 'commit', '-q', '-m', 'greet in Spanish');
      git(trunk, 'push', '-q', 'origin', 'main');
      main = git(trunk, 'rev-parse', 'HEAD');
    }
    const seed = new Store(join(root, 'jobs.sqlite'));
    seed.saveJob({ ...createJob({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo, baseBranch: 'main' }, '2026-12-12T09:00:00.000Z'), stage: 'pr', prUrl: PR });
    seed.saveWorkspace({ jobId: 'job-1', worktree, branch: BRANCH, baseBranch: 'main', baseCommit: trunkCommit });
    seed.close();
    return main;
  }

  const RESOLVED = { 'greet.txt': 'hello\nhola\n', '.work-loop/update.md': '# Brought up to date\n\n- greet.txt: both added a greeting; kept both.\n' };
  const COMMIT = [['add', '-A'], ['commit', '-q', '--no-edit']];

  it('reads the conflict with its files, no more than once at a time, and refuses "It is merged" while it conflicts', async () => {
    prJob();
    const runner = await startRunner({}, { exec: ghExec() });
    await runner.readPrMerge('job-1');
    // Both sides changed greet.txt; theirs.txt and mine.txt changed on one side only.
    expect(jobOf().prMerge).toMatchObject({ state: 'conflicts', files: ['greet.txt'] });
    expect(jobOf().prMerge?.at).toBeTruthy();
    await runner.readPrMerge('job-1');
    await Promise.all([runner.readPrMerge('job-1'), runner.readPrMerge('job-1')]);
    expect(views()).toBe(1);

    // "It is merged" reads again first, past the throttle, and the machine refuses it.
    expect(await runner.markMerged('job-1')).toBe('the PR conflicts with main: Bring up to date first');
    expect(views()).toBe(2);
    expect(jobOf().stage).toBe('pr');
    // Reading wrote nothing: no push, and gh was only asked to view the PR and its checks.
    expect(pushes()).toEqual([]);
    expect(calls.filter((c) => c[0] === 'gh').every((c) => c[1] === 'pr' && (c[2] === 'view' || c[2] === 'checks'))).toBe(true);
  });

  it('reads again by itself after GitHub says UNKNOWN', async () => {
    prJob();
    const answers = ['UNKNOWN'];
    const runner = await startRunner({}, { exec: ghExec(() => answers.shift() ?? null), prMergeRecheckMs: 50 });
    await runner.readPrMerge('job-1');
    expect(jobOf().prMerge).toMatchObject({ state: 'unknown', files: [] });
    await until('the read again', () => jobOf().prMerge?.state === 'conflicts');
    expect(views()).toBe(2);
  });

  it('"It is merged" reads fresh, and moves a mergeable PR to Done', async () => {
    prJob(false);
    const runner = await startRunner({}, { exec: ghExec() });
    expect(await runner.markMerged('job-1')).toBeNull();
    expect(views()).toBe(1);
    expect(jobOf()).toMatchObject({ stage: 'done', prMerge: null });
  });

  it('Bring up to date merges main in before the session, and pushes only the job branch once the step commits', async () => {
    const main = prJob();
    const runner = await startRunner({ update: [{ write: RESOLVED, git: COMMIT }] }, { exec: ghExec() });
    await runner.readPrMerge('job-1');
    expect(runner.dispatch('job-1', { type: 'BringUpToDate' })).toBeNull();
    await until('back at the PR, read again as mergeable', () => jobOf().step === null && jobOf().prMerge?.state === 'mergeable');

    // The app had the merge going before the step started: a fresh session in the job's own worktree.
    const [run] = runsOf('update');
    expect(run).toMatchObject({ resume: false, mergeHead: true, unmerged: ['greet.txt'] });
    expect(resolve(run?.cwd ?? '')).toBe(resolve(worktree));
    expect(run?.prompt).toContain(`The base commit: ${main}`);
    expect(run?.prompt).toContain('started merging the fetched main into this branch');
    // Fix's rules, with the trunk guarded (a repo with no settings counts as business).
    const rules = settingsOf(run).permissions;
    expect(rules.allow).toContain('Bash');
    expect(rules.ask).toContain('Bash(git push *)');
    expect(rules.deny).toContain('Bash(git push * main)');

    // One merge, one push: the job's own branch by its full ref, no force, never main.
    expect(merges()).toHaveLength(1);
    expect(pushes()).toEqual([['git', 'push', 'origin', `refs/heads/${BRANCH}:refs/heads/${BRANCH}`]]);
    expect(branchHasMain()).toBe(true);
    expect(git(join(root, 'origin.git'), 'rev-parse', 'main')).toBe(main);
    expect(git(join(root, 'origin.git'), 'show', `${BRANCH}:greet.txt`)).toBe('hello\nhola');
    expect(jobOf()).toMatchObject({ stage: 'pr', running: false, stopped: null, waiting: null });
    expect(workspaceOf()?.baseCommit).toBe(main);
    // The mark of where the branch was before the update is local only, and gone once it is pushed.
    expect(git(repo, 'for-each-ref', 'refs/work-loop/')).toBe('');
    expect(git(join(root, 'origin.git'), 'for-each-ref', 'refs/work-loop/')).toBe('');
    // The handover the job screen shows.
    expect(SHOWN_HANDOVER).toContain('update.md');
    expect(readFileSync(join(worktree, '.work-loop', 'update.md'), 'utf8')).toContain('greet.txt: both added a greeting');
  });

  it("after Bring up to date pushes, reads the PR at once, and GitHub's stale CONFLICTING right after the push doesn't stick (PR #20, check 4)", async () => {
    prJob();
    // GitHub's first answer after the push is its old one; it works the merge out again after that.
    let staleGiven = 0;
    const answer = (): string | null => {
      if (pushes().length === 0 || staleGiven > 0) return null;
      staleGiven++;
      return 'CONFLICTING';
    };
    /** What the job held at its open PR after the push, read by read. */
    const after: (string | null)[] = [];
    const runner = await startRunner(
      { update: [{ write: RESOLVED, git: COMMIT }] },
      {
        exec: ghExec(answer),
        prMergeRecheckMs: 50,
        onChange: (j) => {
          if (pushes().length > 0 && j.step === null) after.push(j.prMerge?.state ?? null);
        },
      },
    );
    await runner.readPrMerge('job-1');
    expect(jobOf().prMerge?.state).toBe('conflicts');
    const viewsBefore = views();
    expect(runner.dispatch('job-1', { type: 'BringUpToDate' })).toBeNull();
    // Nobody reads by hand from here: the update's end reads at once, and the stale answer is read again.
    await until('the read straight after the push', () => staleGiven === 1);
    await until('mergeable with no hand read', () => jobOf().step === null && jobOf().prMerge?.state === 'mergeable');
    expect(views() - viewsBefore).toBeGreaterThanOrEqual(2);
    expect(after).not.toContain('conflicts');
    expect(after).toContain('unknown');
  });

  it('pushes nothing when the step ends without committing the merge, and stops saying so', async () => {
    prJob();
    const runner = await startRunner({ update: [{ write: RESOLVED }] }, { exec: ghExec() });
    await runner.readPrMerge('job-1');
    expect(runner.dispatch('job-1', { type: 'BringUpToDate' })).toBeNull();
    await until('the stop', () => jobOf().stopped !== null);
    expect(jobOf().stopped?.reason).toBe('the update ended without finishing the merge with main: nothing was pushed');
    expect(jobOf()).toMatchObject({ stage: 'building', step: 'update' });
    expect(pushes()).toEqual([]);
    expect(branchHasMain()).toBe(false);
  });

  it("asks when it can't settle a conflict, pushes nothing, and carries on with the same merge once answered", async () => {
    const main = prJob();
    const runner = await startRunner(
      {
        update: [
          { write: { 'greet.txt': 'hello\n' }, ask: 'Both sides changed the greeting: which wins?' },
          { write: { '.work-loop/update.md': '# Brought up to date\n\n- greet.txt: kept the job\'s, as Nick said.\n' }, git: COMMIT },
        ],
      },
      { exec: ghExec() },
    );
    await runner.readPrMerge('job-1');
    expect(runner.dispatch('job-1', { type: 'BringUpToDate' })).toBeNull();
    await until('the question', () => jobOf().waiting?.kind === 'question');
    expect(jobOf()).toMatchObject({ stage: 'building', step: 'update', running: false });
    expect(pushes()).toEqual([]);
    expect(branchHasMain()).toBe(false);

    expect(runner.dispatch('job-1', { type: 'QuestionAnswered', answer: "The job's greeting wins" })).toBeNull();
    await until('back at the PR', () => jobOf().step === null && jobOf().prMerge?.state === 'mergeable');
    const [asked, resumed] = runsOf('update');
    expect(resumed).toMatchObject({ resume: true, sessionId: asked?.sessionId, mergeHead: true });
    expect(resumed?.prompt).toContain("Nick's answer:\nThe job's greeting wins");
    // The merge the app started is the one carried on: not merged again, and the first run's resolution kept.
    expect(merges()).toHaveLength(1);
    expect(git(join(root, 'origin.git'), 'show', `${BRANCH}:greet.txt`)).toBe('hello');
    expect(git(join(root, 'origin.git'), 'merge-base', '--is-ancestor', main, BRANCH)).toBe('');
    expect(pushes()).toHaveLength(1);
  });

  it('Leave it as it was undoes the merge in the worktree, pushes nothing, and reads the PR again', async () => {
    prJob();
    const runner = await startRunner({ update: [{ ask: 'Which greeting wins?' }] }, { exec: ghExec() });
    await runner.readPrMerge('job-1');
    expect(runner.dispatch('job-1', { type: 'BringUpToDate' })).toBeNull();
    await until('the question', () => jobOf().waiting?.kind === 'question');
    const viewsBefore = views();

    expect(runner.dispatch('job-1', { type: 'LeaveUpdate' })).toBeNull();
    await until('the merge undone', () => {
      try {
        git(worktree, 'rev-parse', '-q', '--verify', 'MERGE_HEAD');
        return false;
      } catch {
        return true;
      }
    });
    await until('read again', () => views() > viewsBefore);
    expect(jobOf()).toMatchObject({ stage: 'pr', step: null, waiting: null, prMerge: { state: 'conflicts' } });
    expect(git(worktree, 'status', '--porcelain')).toBe('');
    expect(pushes()).toEqual([]);
  });

  it('Leave it as it was undoes a merge the step committed before it asked, so a later Bring up to date pushes nothing Nick left', async () => {
    prJob();
    // The skill commits first when the test command takes a range, then asks when the tests fail.
    const runner = await startRunner({ update: [{ write: RESOLVED, git: COMMIT, ask: 'The tests fail after the merge: how?' }, {}] }, { exec: ghExec() });
    await runner.readPrMerge('job-1');
    expect(runner.dispatch('job-1', { type: 'BringUpToDate' })).toBeNull();
    await until('the question', () => jobOf().waiting?.kind === 'question');
    expect(pushes()).toEqual([]);

    expect(runner.dispatch('job-1', { type: 'LeaveUpdate' })).toBeNull();
    await until('back at the PR', () => jobOf().step === null);
    // "Undoes the merge in the worktree": the job's branch no longer holds main.
    let localHasMain = true;
    try {
      git(worktree, 'merge-base', '--is-ancestor', 'origin/main', 'HEAD');
    } catch {
      localHasMain = false;
    }
    expect.soft(localHasMain).toBe(false);

    // Pressing Bring up to date again starts a fresh merge; a step that settles nothing pushes nothing.
    expect(runner.dispatch('job-1', { type: 'BringUpToDate' })).toBeNull();
    await until('the second update ends', () => runsOf('update').length === 2 && jobOf().running === false);
    expect(pushes()).toEqual([]);
  });
});

describe('investigating first', () => {
  it('runs understand in a plain folder, searching the known repos read-only, and waits with the repo it found', async () => {
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [repo]: { name: 'scratch' } }));
    const found = { '.work-loop/found.md': 'Repo: scratch\nWhy: the greeting is built there\n' };
    const runner = await startRunner({ understand: [{ write: found }] });
    await runner.add({ id: 'job-1', request: 'Read ND-7, find the problem and fix it.', kind: 'investigate', ticketKey: 'ND-7', repoPath: '', baseBranch: '' });
    await until('the repo found', () => jobOf().waiting?.kind === 'repo-found');
    expect(jobOf().waiting).toEqual({ kind: 'repo-found', repo: 'scratch', why: 'the greeting is built there' });
    expect(jobOf().jiraWrites).toEqual([]);

    const run = runsOf('understand')[0];
    // Not a worktree: a folder of its own under the work root, with no git in it.
    expect(run?.cwd.replace(/\\/g, '/')).toContain('/work/investigate/job-1');
    expect(existsSync(join(run?.cwd ?? '', '.git'))).toBe(false);
    expect(run?.prompt).toContain("This job is an investigation: Nick doesn't know the repo yet.");
    expect(run?.prompt).toContain(`scratch (${repo})`);
    const rules = settingsOf(run).permissions;
    const repoRule = `${absoluteRulePath(repo)}/**`;
    expect(rules.allow).toContain(`Read(${repoRule})`);
    expect(rules.deny).toContain(`Edit(${repoRule})`);
    expect(rules.allow).not.toContain('Bash');
  });

  it('closes as stopped when it writes stop.md, and keeps its folder as the record', async () => {
    const runner = await startRunner({ understand: [{ write: { '.work-loop/stop.md': 'An automated report email, not code.' } }] });
    await runner.add({ id: 'job-1', request: 'Read ND-7, find the problem and fix it.', kind: 'investigate', ticketKey: 'ND-7', repoPath: '', baseBranch: '' });
    await until('the job to close', () => jobOf().closed !== null);
    expect(jobOf().closed?.reason).toBe('understand stopped it: An automated report email, not code.');
    expect(existsSync(join(runsOf('understand')[0]?.cwd ?? '', '.work-loop', 'stop.md'))).toBe(true);
  });
});

describe('planning a phase', () => {
  /** A plan.md as the planning step writes it: the list, then the one json block. */
  const planMd = (jobs: object[], goal = 'Greet people'): string =>
    `# Phase plan\n\nThe jobs, in order.\n\n\`\`\`json\n${JSON.stringify({ goal, phase: { name: 'Greeter', jobs } }, null, 2)}\n\`\`\`\n`;
  const job = (id: string, dependsOn: string[] = [], repo = 'scratch') => ({ id, request: `Do ${id}`, repo, dependsOn, doneWhen: `${id} is done` });
  /** A small plain brief, cut into three jobs: G2 needs G1; G3 stands alone. */
  const THREE = { '.work-loop/plan.md': planMd([job('G1'), job('G2', ['G1']), job('G3')]) };
  const TWO = { '.work-loop/plan.md': planMd([job('G1'), job('G2', ['G1'])]) };

  let brief: string;
  beforeEach(() => {
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [repo]: { name: 'scratch' } }));
    mkdirSync(join(root, 'vault', 'Projects'), { recursive: true });
    brief = join(root, 'vault', 'Projects', 'Greeter brief.md');
    writeFileSync(brief, 'Add a greeting: a greet command, its test, and a README line.\n');
  });

  const addPlanning = (r: Runner) =>
    r.add({ id: 'job-1', request: `Plan a phase of Greeter from ${brief}`, kind: 'plan-phase', ticketKey: null, repoPath: '', baseBranch: '', planning: { project: 'Greeter', brief } });
  const atGate = () => jobOf().waiting?.kind === 'approve-phase' && (jobOf().waiting as { state: string }).state === 'asking';
  const projectView = () => {
    const store = stores[stores.length - 1] as Store;
    return new Projects({ dataDir: join(root, 'data'), store, add: () => Promise.reject(new Error('not in this test')) }).view('Greeter');
  };

  it('reads in a plain folder, writes plan.md and waits at the gate; Approve adds its jobs to the project, independent ones offered', async () => {
    const runner = await startRunner({ 'plan-phase': [{ write: THREE }] });
    await addPlanning(runner);
    await until('the phase gate', atGate);
    expect(jobOf().stage).toBe('plan');
    expect(jobOf().jiraWrites).toEqual([]);

    const run = runsOf('plan-phase')[0];
    expect(run?.cwd.replace(/\\/g, '/')).toContain('/work/plan/job-1');
    expect(existsSync(join(run?.cwd ?? '', '.git'))).toBe(false);
    expect(run?.prompt).toContain('The project: Greeter. It is new');
    expect(run?.prompt).toContain(`The brief: ${brief}`);
    expect(run?.prompt).toContain(`scratch (${repo})`);
    expect(run?.addDir).toBe(false);
    const rules = settingsOf(run).permissions;
    expect(rules.allow).toEqual(expect.arrayContaining([`Read(${absoluteRulePath(repo)}/**)`, `Read(${absoluteRulePath(join(root, 'vault', 'Projects'))}/**)`]));
    expect(rules.deny).toEqual(expect.arrayContaining([`Edit(${absoluteRulePath(repo)}/**)`, `Edit(${absoluteRulePath(join(root, 'vault', 'Projects'))}/**)`]));
    expect(rules.allow).not.toContain('Bash');
    // Nothing is in the project until Nick approves.
    expect(projectView()).toBeNull();

    expect(runner.dispatch('job-1', { type: 'PlanApproved' })).toBeNull();
    await until('the job to be done', () => jobOf().stage === 'done');
    expect(jobOf().closed).toBeNull();
    expect(existsSync(join(root, 'data', 'projects', 'greeter.json'))).toBe(true);
    const view = projectView();
    expect(view?.goal).toBe('Greet people');
    expect(view?.phases[0]?.jobs.map((j) => [j.id, j.state])).toEqual([
      ['G1', 'offered'],
      ['G2', 'waiting'],
      ['G3', 'offered'],
    ]);
    // Planning changed no repo: the scratch repo has no worktree and nothing new.
    expect(execFileSync('git', ['worktree', 'list'], { cwd: repo, encoding: 'utf8' }).trim().split('\n')).toHaveLength(1);
    expect(execFileSync('git', ['status', '--short'], { cwd: repo, encoding: 'utf8' }).trim()).toBe('');
  });

  it('Send back reruns the step on its session with the note, back to the gate; then Approve adds what it wrote then', async () => {
    const runner = await startRunner({ 'plan-phase': [{ write: TWO }, { write: THREE }] });
    await addPlanning(runner);
    await until('the phase gate', atGate);
    expect(runner.dispatch('job-1', { type: 'PlanRejected', feedback: '' })).toMatch(/say what to change/);
    expect(runner.dispatch('job-1', { type: 'PlanRejected', feedback: 'The README line is its own job' })).toBeNull();
    await until('the second run', () => runsOf('plan-phase').length === 2);
    await until('the phase gate again', atGate);
    const [first, second] = runsOf('plan-phase');
    expect(second?.resume).toBe(true);
    expect(second?.sessionId).toBe(first?.sessionId);
    expect(second?.prompt).toContain('Message:\nThe README line is its own job');
    expect(projectView()).toBeNull();

    runner.dispatch('job-1', { type: 'PlanApproved' });
    await until('the job to be done', () => jobOf().stage === 'done');
    expect(projectView()?.phases[0]?.jobs.map((j) => j.id)).toEqual(['G1', 'G2', 'G3']);
  });

  it("stops with the reason when plan.md can't be added, and never reaches the gate", async () => {
    const runner = await startRunner({ 'plan-phase': [{ write: { '.work-loop/plan.md': planMd([job('G1', [], 'nowhere')]) } }] });
    await addPlanning(runner);
    await until('the stop', () => jobOf().stopped !== null);
    expect(jobOf().stopped?.reason).toBe("plan.md can't be added to the project: G1: no repo called nowhere in repos.json");
    expect(jobOf().waiting).toBeNull();
    expect(existsSync(join(root, 'data', 'projects', 'greeter.json'))).toBe(false);
  });

  it('a write that fails keeps the gate with why, and writes nothing', async () => {
    const runner = await startRunner({ 'plan-phase': [{ write: THREE }] });
    await addPlanning(runner);
    await until('the phase gate', atGate);
    // Meanwhile a project file called greeter.json appears, for another project: the app won't write over it.
    mkdirSync(join(root, 'data', 'projects'), { recursive: true });
    writeFileSync(join(root, 'data', 'projects', 'greeter.json'), '{ "name": "Someone else", ');
    runner.dispatch('job-1', { type: 'PlanApproved' });
    await until('the failed write', () => (jobOf().waiting as { state?: string } | null)?.state === 'failed');
    // It may be Greeter's own file mid-edit: the app says so, and makes no second file.
    expect((jobOf().waiting as { error: string }).error).toMatch(/Greeter isn't among the projects, but a project file doesn't load \(greeter.json: doesn't parse/);
    expect(waitsOnYou(jobOf())).toBe(true);
    expect(readFileSync(join(root, 'data', 'projects', 'greeter.json'), 'utf8')).toBe('{ "name": "Someone else", ');
  });
});

describe('a new repo', () => {
  const IDENTITY = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  const spec = { name: 'demo', host: 'github', owner: 'Wardy-uk', repoKind: 'personal', starter: 'empty' } as const;
  let calls: string[][];
  let ghFails: string | null;
  const remote = (): string => join(root, 'demo-remote.git').replace(/\\/g, '/');

  /** Real git with a test identity; gh faked: a local bare repo stands in for the one it makes, added as origin. */
  const newRepoExec: Exec = async (file, args, opts) => {
    calls.push([file, ...args]);
    if (file === 'gh') {
      if (ghFails !== null) return { code: 1, stdout: '', stderr: ghFails };
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote()]);
      execFileSync('git', ['remote', 'add', 'origin', remote()], { cwd: opts?.cwd });
      return { code: 0, stdout: 'https://github.com/Wardy-uk/demo\n', stderr: '' };
    }
    return realExec(file, args, { ...opts, env: { ...(opts?.env ?? process.env), ...IDENTITY } });
  };
  const remoteCalls = (): string[][] => calls.filter((c) => c[0] === 'gh' || c[0] === 'az' || (c[0] === 'cmd.exe' && c[3] === 'az') || (c[0] === 'git' && c[1] === 'push'));
  const reposJsonFile = (): string => join(root, 'data', 'repos.json');
  let ready: { name: string; path: string }[];

  beforeEach(() => {
    calls = [];
    ghFails = null;
    ready = [];
  });

  const start = (): Promise<Runner> =>
    startRunner({ understand: [{ ask: 'Which file?' }] }, { exec: newRepoExec, onRepoReady: (r) => ready.push(r) });
  const addNewRepo = (r: Runner) => r.addNewRepo({ id: 'job-1', request: 'Build a thing', kind: 'build', ticketKey: null }, spec);

  it('makes the repo locally and waits on the card, with no step started and nothing remote', async () => {
    const runner = await start();
    const job = await addNewRepo(runner);
    expect(job.repoPath).toBe(`${join(root, 'data', 'work', 'repos', 'demo').replace(/\\/g, '/')}`);
    expect(job.baseBranch).toBe('main');
    expect(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: job.repoPath, encoding: 'utf8' }).trim()).toBe('1');
    await new Promise((r) => setTimeout(r, 300));
    expect(jobOf().waiting).toEqual({ kind: 'create-remote', state: 'asking', error: null, ...spec });
    expect(describeWait(jobOf().waiting as Wait)).toBe('Create Wardy-uk/demo on GitHub (private) and push main?');
    expect(waitsOnYou(jobOf())).toBe(true);
    expect(jobOf().stage).toBe('queued');
    expect(logged()).toEqual([]);
    expect(remoteCalls()).toEqual([]);
  });

  it('Yes makes the private repo with gh, pushes main, adds it to repos.json as personal, opens it for trust, then starts', async () => {
    const runner = await start();
    const job = await addNewRepo(runner);
    expect(runner.dispatch('job-1', { type: 'CreateRemoteAnswered', yes: true })).toBeNull();
    await until('understand to start', () => runsOf('understand').length === 1);
    expect(calls.filter((c) => c[0] === 'gh')).toEqual([['gh', 'repo', 'create', 'Wardy-uk/demo', '--private', '--source', job.repoPath, '--remote', 'origin']]);
    expect(calls.some((c) => c[0] === 'git' && c.slice(1).join(' ') === 'push -u origin main')).toBe(true);
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: job.repoPath, encoding: 'utf8' }).trim();
    expect(execFileSync('git', ['rev-parse', 'main'], { cwd: remote(), encoding: 'utf8' }).trim()).toBe(head);
    expect(JSON.parse(readFileSync(reposJsonFile(), 'utf8'))).toEqual({
      [job.repoPath]: { name: 'demo', trunk: 'main', protectTrunk: false, askOnStartup: false },
    });
    expect(ready).toEqual([{ name: 'demo', path: job.repoPath }]);
    // The job started from the remote's main, in a worktree of the new repo.
    expect(workspaceOf()?.baseCommit).toBe(head);
    expect(jobOf().waiting?.kind).not.toBe('create-remote');
  });

  it('No ends the job, keeps the local repo and its commit, and makes nothing remote', async () => {
    const runner = await start();
    const job = await addNewRepo(runner);
    expect(runner.dispatch('job-1', { type: 'CreateRemoteAnswered', yes: false })).toBeNull();
    expect(jobOf().stage).toBe('done');
    expect(jobOf().closed?.reason).toBe(`kept the local repo at ${job.repoPath}; nothing was made on GitHub`);
    await new Promise((r) => setTimeout(r, 300));
    expect(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: job.repoPath, encoding: 'utf8' }).trim()).toBe('1');
    expect(existsSync(join(job.repoPath, 'AGENTS.md'))).toBe(true);
    expect(existsSync(reposJsonFile())).toBe(false);
    expect(remoteCalls()).toEqual([]);
    expect(logged()).toEqual([]);
  });

  it('a failed gh keeps the card with the error, adds nothing and starts nothing; Yes again carries on', async () => {
    const runner = await start();
    await addNewRepo(runner);
    ghFails = 'GraphQL: Name already exists on this account';
    runner.dispatch('job-1', { type: 'CreateRemoteAnswered', yes: true });
    await until('the try to fail', () => jobOf().waiting?.kind === 'create-remote' && (jobOf().waiting as { state: string }).state === 'failed');
    expect((jobOf().waiting as { error: string }).error).toContain('Name already exists on this account');
    expect(waitsOnYou(jobOf())).toBe(true);
    expect(existsSync(reposJsonFile())).toBe(false);
    expect(ready).toEqual([]);
    await new Promise((r) => setTimeout(r, 300));
    expect(logged()).toEqual([]);

    ghFails = null;
    expect(runner.dispatch('job-1', { type: 'CreateRemoteAnswered', yes: true })).toBeNull();
    await until('understand to start', () => runsOf('understand').length === 1);
    expect(existsSync(reposJsonFile())).toBe(true);
  });
});

describe('after the merge', () => {
  /** The merge commit: the trunk's commit, a real one in the checkout, as runDeploy reads it there. */
  let SHA: string;
  /** Its first 7, as the card shows it. */
  let SHORT: string;
  const PR = 'https://github.com/example/repo/pull/7';
  /** What the fake `gh pr view <url> --json state,mergeCommit` says, by PR link; a missing one fails. */
  let prs: Record<string, { state: string; sha?: string } | 'fails'>;
  /** Every PR link gh was asked about. */
  let asked: string[];

  beforeEach(() => {
    prs = {};
    asked = [];
    SHA = trunkCommit;
    SHORT = SHA.slice(0, 7);
    // Untracked scripts in the repo's checkout, for the recipes' run steps: one records what ran, one fails.
    writeFileSync(join(repo, 'record.cjs'), "require('fs').appendFileSync('ran.txt', process.argv[2] + ' ' + process.cwd() + '\\n');\n");
    writeFileSync(join(repo, 'fail.cjs'), "console.error('boom: the deploy broke'); process.exit(4);\n");
  });

  const ran = (): string[] => (existsSync(join(repo, 'ran.txt')) ? readFileSync(join(repo, 'ran.txt'), 'utf8').trim().split(/\r?\n/) : []);

  /** gh is faked; twg always fails, so no test reads or writes the real Jira; git and the recipes are real. */
  const mergeExec: Exec = async (file, args, opts) => {
    if (file === 'gh' && args[0] === 'pr' && args[1] === 'view') {
      const url = args[args.length - 1] ?? '';
      asked.push(url);
      const pr = prs[url];
      if (pr === undefined || pr === 'fails') return { code: 1, stdout: '', stderr: 'gh: could not reach GitHub' };
      return { code: 0, stdout: JSON.stringify({ state: pr.state, mergeCommit: pr.sha ? { oid: pr.sha } : null }), stderr: '' };
    }
    if (file === 'twg' || file === 'gh') return { code: 1, stdout: '', stderr: `${file} is not faked here` };
    return realExec(file, args, opts);
  };

  /** A job sitting at its open PR, saved before the runner starts. */
  function seedAtPr(id: string, extra: Partial<Job> = {}): void {
    const seed = new Store(join(root, 'jobs.sqlite'));
    seed.saveJob({
      ...createJob({ id, request: `Change ${id}`, kind: 'build', repoPath: repo, baseBranch: 'main' }, '2026-12-12T09:00:00.000Z'),
      stage: 'pr',
      prUrl: PR,
      prOpenedAt: '2026-12-12T10:00:00.000Z',
      ...extra,
    });
    seed.close();
  }

  const start = (extra: Partial<RunnerOptions> = {}, script: Script = {}): Promise<Runner> => startRunner(script, { exec: mergeExec, ...extra });
  const job = (id = 'job-1'): Job => (stores[stores.length - 1] as Store).getJob(id) as Job;
  const RECORD = { name: 'record', type: 'run', command: 'node record.cjs <sha>' };
  /** A recipe in main's shape; the live commit is the checkout's own HEAD. */
  const recipe = (...steps: object[]) => ({ deployedSha: { command: 'git rev-parse HEAD' }, steps });
  const RESTART = recipe({ name: 'restart', type: 'restart-self' });

  it('a watch round marks a merged PR merged, as ctl merged does; open, closed or unreadable PRs stay as they are', async () => {
    repoSettings({ deployAfterMerge: 'off' });
    seedAtPr('job-1', { kind: 'ticket', ticketKey: 'ND-7' });
    seedAtPr('open', { prUrl: `${PR}0` });
    seedAtPr('closed', { prUrl: `${PR}1` });
    seedAtPr('unreadable', { prUrl: `${PR}2` });
    seedAtPr('queued', { stage: 'queued', prUrl: `${PR}3` });
    seedAtPr('cleared', { stage: 'pr', prUrl: `${PR}4`, cleared: { at: '2026-12-12T11:00:00.000Z', auto: false } });
    prs = { [PR]: { state: 'MERGED', sha: SHA }, [`${PR}0`]: { state: 'OPEN' }, [`${PR}1`]: { state: 'CLOSED' }, [`${PR}2`]: 'fails', [`${PR}3`]: { state: 'MERGED', sha: SHA }, [`${PR}4`]: { state: 'MERGED', sha: SHA } };
    const runner = await start();

    await runner.watchPrs();
    expect(job()).toMatchObject({ stage: 'done', closed: null, step: null });
    // The merged Jira read is on the job, as after ctl merged (twg fails here, so it waits to be retried).
    expect(job().jiraWrites.map((w) => w.id)).toEqual(['read-merged']);
    for (const id of ['open', 'closed', 'unreadable']) {
      expect(job(id)).toMatchObject({ stage: 'pr', closed: null, deploy: null });
      expect(waitsOnYou(job(id))).toBe(false);
    }
    // A job not at its PR, or cleared, is never asked about.
    expect(asked).not.toContain(`${PR}3`);
    expect(asked).not.toContain(`${PR}4`);
    // (The queued one is started by the scheduler as usual: it is simply not taken for merged.)
    expect(job('queued').stage).not.toBe('done');
    expect(job('cleared').stage).toBe('pr');
  });

  /** twg for ND-7 at To Peer Review with one linked NT: reads only. */
  const peerReviewTwg: Exec = async (file, args, opts) => {
    if (file !== 'twg') return mergeExec(file, args, opts);
    const command = args.slice(0, args.findIndex((a) => a.startsWith('-'))).join(' ');
    if (command === 'user get') return { code: 0, stdout: JSON.stringify({ data: { accountId: 'acc-nick', name: 'Nick Ward' } }), stderr: '' };
    const issue = { key: 'ND-7', status: { name: 'To Peer Review' }, assignee: { accountId: 'acc-nick' }, issuelinks: [{ inwardIssue: { key: 'NT-9' } }] };
    return { code: 0, stdout: JSON.stringify({ data: command.startsWith('jira workitem get') ? [issue] : {} }), stderr: '' };
  };

  it('the last part to merge drafts the resolve; a part merging while another is open, skipped or ended drafts none (done-when 6)', async () => {
    repoSettings({ deployAfterMerge: 'off' });
    const others: Record<string, { plannedId: string; jobId: string | null; state: 'planned' | 'running' | 'merged' | 'ended' }> = {
      last: { plannedId: 'B', jobId: 'job-2', state: 'merged' },
      open: { plannedId: 'B', jobId: 'job-2', state: 'running' },
      skipped: { plannedId: 'B', jobId: null, state: 'planned' },
      ended: { plannedId: 'B', jobId: 'job-2', state: 'ended' },
    };
    prs = {};
    for (const id of Object.keys(others)) {
      seedAtPr(id, { kind: 'ticket', ticketKey: 'ND-7', prUrl: `${PR}-${id}` });
      prs[`${PR}-${id}`] = { state: 'MERGED', sha: SHA };
    }
    const runner = await start({ exec: peerReviewTwg, ticketParts: (j) => [others[j.id] as (typeof others)[string]] });
    await runner.watchPrs();
    await until('every merged read ended', () => Object.keys(others).every((id) => job(id).stage === 'done' && !job(id).jiraWrites.some((w) => w.state === 'writing')));
    // Only the last part to merge drafts the NT notes and the move to Done.
    expect(job('last').jiraWrites.map((w) => w.id)).toEqual(['merged-1', 'merged-2', 'merged-3']);
    expect(job('last').jiraWrites.map((w) => w.kind)).toEqual(['internal-note', 'labs', 'transition']);
    for (const id of ['open', 'skipped', 'ended']) {
      expect(job(id).jiraWrites, id).toEqual([]);
      // It ends in Done with nothing waiting on Nick.
      expect(job(id)).toMatchObject({ stage: 'done', closed: null });
      expect(waitsOnYou(job(id)), id).toBe(false);
    }
  });

  it('two parts merged in the same watch round resolve the ticket once, not twice', async () => {
    repoSettings({ deployAfterMerge: 'off' });
    prs = {};
    for (const id of ['part-a', 'part-b']) {
      seedAtPr(id, { kind: 'ticket', ticketKey: 'ND-7', prUrl: `${PR}-${id}` });
      prs[`${PR}-${id}`] = { state: 'MERGED', sha: SHA };
    }
    // twg answers a little slower than gh, as the real one does.
    const slowTwg: Exec = async (file, args, opts) => {
      if (file === 'twg') await new Promise((r) => setTimeout(r, 50));
      return peerReviewTwg(file, args, opts);
    };
    const other = (id: string) => (id === 'part-a' ? 'part-b' : 'part-a');
    const runner = await start({
      exec: slowTwg,
      // The other part's state as the project view gives it: Done and not closed is merged.
      ticketParts: (j) => {
        const o = job(other(j.id));
        return [{ plannedId: other(j.id), jobId: o.id, state: o.stage === 'done' && o.closed === null ? 'merged' : 'running' }];
      },
    });
    await runner.watchPrs();
    await until('every merged read ended', () =>
      ['part-a', 'part-b'].every((id) => job(id).stage === 'done' && !job(id).jiraWrites.some((w) => w.state === 'writing')),
    );
    const resolving = ['part-a', 'part-b'].filter((id) => job(id).jiraWrites.some((w) => w.kind === 'transition'));
    expect(resolving).toHaveLength(1);
  });

  it('asks again by itself every few minutes (the interval set short here)', async () => {
    repoSettings({ deployAfterMerge: 'off' });
    seedAtPr('job-1');
    prs = { [PR]: { state: 'OPEN' } };
    await start({ prWatchEveryMs: 50 });
    await until('a first round', () => asked.length > 0);
    expect(job().stage).toBe('pr');
    prs = { [PR]: { state: 'MERGED', sha: SHA } };
    await until('the merge seen', () => job().stage === 'done');
  });

  it('auto: deploys the merge commit at once, in the checkout, and records each step as done', async () => {
    repoSettings({ deployAfterMerge: 'auto', deploy: recipe(RECORD) });
    seedAtPr('job-1');
    prs = { [PR]: { state: 'MERGED', sha: SHA } };
    const runner = await start();
    await runner.watchPrs();
    await until('the deploy to finish', () => job().deploy?.state === 'done');
    expect(job().deploy?.steps).toEqual([{ line: 'record', state: 'ok', output: null }]);
    expect(ran()).toHaveLength(1);
    expect(ran()[0]?.startsWith(`${SHA} `)).toBe(true);
    expect(ran()[0]?.toLowerCase().replace(/\\/g, '/')).toContain(resolve(repo).toLowerCase().replace(/\\/g, '/'));
    expect(waitsOnYou(job())).toBe(false);
  });

  it('card: runs nothing and asks "Deploy <7> of <repo>?"; Not now stops the wait; Yes later runs it', async () => {
    repoSettings({ name: 'scratch', deployAfterMerge: 'card', deploy: recipe(RECORD) });
    seedAtPr('job-1');
    prs = { [PR]: { state: 'MERGED', sha: SHA } };
    const runner = await start();
    await runner.watchPrs();
    expect(job().deploy?.state).toBe('asking');
    expect(waitsOnYou(job())).toBe(true);
    expect(deployQuestion(job().deploy as Deploy)).toBe(`Deploy ${SHORT} of scratch?`);
    await new Promise((r) => setTimeout(r, 300));
    expect(ran()).toEqual([]);

    expect(runner.dispatch('job-1', { type: 'DeployAnswered', choice: 'not-now' })).toBeNull();
    expect(waitsOnYou(job())).toBe(false);
    expect(ran()).toEqual([]);

    expect(runner.dispatch('job-1', { type: 'DeployAnswered', choice: 'yes' })).toBeNull();
    await until('the deploy to finish', () => job().deploy?.state === 'done');
    expect(ran()).toHaveLength(1);
  });

  it('off, or a personal repo with no setting: nothing runs, no card, nothing waits', async () => {
    for (const config of [{ deployAfterMerge: 'off', deploy: recipe(RECORD) }, { protectTrunk: false, askOnStartup: false, deploy: recipe(RECORD) }]) {
      repoSettings(config);
      seedAtPr(`job-${config.deployAfterMerge ?? 'personal'}`);
    }
    prs = { [PR]: { state: 'MERGED', sha: SHA } };
    const runner = await start();
    // The settings are read when each merge is seen: the first job under off, the second as a personal repo.
    repoSettings({ deployAfterMerge: 'off', deploy: recipe(RECORD) });
    runner.dispatch('job-off', { type: 'PrMerged', sha: SHA });
    repoSettings({ protectTrunk: false, askOnStartup: false, deploy: recipe(RECORD) });
    runner.dispatch('job-personal', { type: 'PrMerged', sha: SHA });
    await new Promise((r) => setTimeout(r, 300));
    for (const id of ['job-off', 'job-personal']) {
      expect(job(id)).toMatchObject({ stage: 'done', deploy: null });
      expect(waitsOnYou(job(id))).toBe(false);
    }
    expect(ran()).toEqual([]);
  });

  it('no recipe: nothing runs, no card, and the job says no recipe is set for the repo', async () => {
    repoSettings({ name: 'scratch', deployAfterMerge: 'auto' });
    seedAtPr('job-1');
    const runner = await start();
    // Marked by hand: with no recipe, the merge commit isn't even read.
    expect(runner.dispatch('job-1', { type: 'PrMerged' })).toBeNull();
    expect(job().deploy).toMatchObject({ state: 'none', steps: [] });
    expect(deployStatus(job())).toBe('No deploy recipe for scratch: nothing deployed.');
    expect(waitsOnYou(job())).toBe(false);
    expect(asked).toEqual([]);
  });

  it('a failing step stops the recipe, shows its output, keeps the log and waits; Retry runs from the top and passes', async () => {
    repoSettings({ deployAfterMerge: 'auto', deploy: recipe(RECORD, { name: 'fail', type: 'run', command: 'node fail.cjs' }, { name: 'third', type: 'run', command: 'node record.cjs third' }) });
    seedAtPr('job-1');
    const runner = await start();
    expect(runner.dispatch('job-1', { type: 'PrMerged', sha: SHA })).toBeNull();
    await until('the deploy to fail', () => job().deploy?.state === 'failed');
    const d = job().deploy as Deploy;
    expect(d.steps.map((s) => s.state)).toEqual(['ok', 'failed', 'pending']);
    expect(d.steps[1]).toMatchObject({ line: 'fail', output: expect.stringContaining('boom: the deploy broke') });
    expect(d.error).toBe('exit 4: boom: the deploy broke');
    expect(deployStatus(job())).toBe('Deploy failed: fail: exit 4: boom: the deploy broke');
    expect(ran()).toHaveLength(1);
    expect(d.log).not.toBeNull();
    expect(readFileSync(d.log as string, 'utf8')).toContain('boom: the deploy broke');
    expect(waitsOnYou(job())).toBe(true);
    expect(waitItems(job()).map((i) => i.kind)).toEqual(['deploy']);

    // Nick fixes it; Retry runs every step again, from the first.
    writeFileSync(join(repo, 'fail.cjs'), 'process.exit(0);\n');
    expect(runner.dispatch('job-1', { type: 'DeployAnswered', choice: 'yes' })).toBeNull();
    await until('the retry to pass', () => job().deploy?.state === 'done');
    expect(ran()).toHaveLength(3);
    expect(job().deploy?.log).not.toBe(d.log);
    expect(waitsOnYou(job())).toBe(false);
  });

  it('a merge marked by hand reads the merge commit from the PR and deploys it; if it cannot, the deploy fails with why and waits', async () => {
    repoSettings({ deployAfterMerge: 'auto', deploy: recipe(RECORD) });
    seedAtPr('job-1');
    seedAtPr('job-2', { prUrl: `${PR}9` });
    prs = { [PR]: { state: 'MERGED', sha: SHA }, [`${PR}9`]: 'fails' };
    const runner = await start();
    expect(runner.dispatch('job-1', { type: 'PrMerged' })).toBeNull();
    await until('the deploy to finish', () => job().deploy?.state === 'done');
    expect(job().deploy?.sha).toBe(SHA);
    expect(ran()[0]?.startsWith(`${SHA} `)).toBe(true);

    expect(runner.dispatch('job-2', { type: 'PrMerged' })).toBeNull();
    await until('the deploy to fail', () => job('job-2').deploy?.state === 'failed');
    expect(job('job-2').deploy?.error).toContain("couldn't read the merge commit from the PR");
    expect(job('job-2').deploy?.error).toContain('could not reach GitHub');
    expect(waitsOnYou(job('job-2'))).toBe(true);
    expect(ran()).toHaveLength(1);
  });

  it("a deployedSha check that fails on the same content under another commit id waits on Nick; Realign, on his press, moves the host's branch and the deploy runs again to the end", async () => {
    // pi5's live commit is the merge commit recommitted: the same tree and parent, another id (computed here, never written).
    const tree = execFileSync('git', ['rev-parse', `${SHA}^{tree}`], { cwd: repo, encoding: 'utf8' }).trim();
    let parent: string | null = null;
    try {
      parent = execFileSync('git', ['rev-parse', `${SHA}^`], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      // The scratch repo's first commit has no parent.
    }
    const text = `tree ${tree}\n${parent ? `parent ${parent}\n` : ''}author Pi <pi@example.invalid> 1700000000 +0000\ncommitter Pi <pi@example.invalid> 1700000000 +0000\n\nrecommitted on pi5\n`;
    const live = execFileSync('git', ['hash-object', '-t', 'commit', '--stdin'], { cwd: repo, input: text, encoding: 'utf8' }).trim();
    expect(live).not.toBe(SHA);

    const short = (s: string): string => s.slice(0, 7);
    const CHECKOUT = '/mnt/data/nuero';
    const LIVE_CMD = `git -C ${CHECKOUT} rev-parse HEAD`;
    const host = { head: live, pushes: [] as string[][], moves: [] as string[] };
    const exec: Exec = async (file, args, opts) => {
      if (file === 'git' && args[0] === 'push' && args[1]?.startsWith('pi5:')) {
        host.pushes.push(args);
        return { code: 0, stdout: '', stderr: '' };
      }
      if (file !== 'ssh') return mergeExec(file, args, opts);
      const command = args[args.length - 1] as string;
      if (command === LIVE_CMD) return { code: 0, stdout: `${host.head}\n`, stderr: '' };
      if (command.includes('log -n 30')) return { code: 0, stdout: `${live}\t${tree}\t${parent ?? ''}\trecommitted on pi5\n`, stderr: '' };
      if (command.includes('echo "branch=')) return { code: 0, stdout: `branch=main\nhead=${host.head}\n`, stderr: '' };
      if (command.includes('git update-ref')) {
        host.moves.push(command);
        host.head = SHA;
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    repoSettings({ name: 'neuro', trunk: 'main', deployAfterMerge: 'auto', deploy: { deployedSha: { host: 'pi5', command: LIVE_CMD, checkout: CHECKOUT }, steps: [RECORD] } });
    seedAtPr('job-1');
    prs = { [PR]: { state: 'MERGED', sha: SHA } };
    const runner = await start({ exec });
    await runner.watchPrs();
    await until('the deploy to fail its check', () => job().deploy?.state === 'failed');

    // It says which case it is, offers Realign, and has done nothing to the host.
    const d = job().deploy as Deploy;
    expect(d.diagnosis).toMatchObject({ case: 'same-content', host: 'pi5', live, match: SHA, refused: null });
    expect(d.error).toContain(`pi5 holds the same files and parent as ${short(SHA)} here`);
    expect(d.error).not.toContain('git fetch, then try again');
    expect(waitsOnYou(job())).toBe(true);
    expect(host.pushes).toEqual([]);
    expect(host.moves).toEqual([]);
    expect(ran()).toEqual([]);

    // Only his press runs it.
    expect(runner.dispatch('job-1', { type: 'DeployRealign', to: 'f'.repeat(40) })).toMatch(/the card has changed/);
    expect(host.moves).toEqual([]);
    expect(runner.dispatch('job-1', { type: 'DeployRealign', to: SHA })).toBeNull();
    await until('the deploy to finish', () => job().deploy?.state === 'done');
    expect(host.pushes).toEqual([['push', `pi5:${CHECKOUT}`, `${SHA}:refs/ariadne/realign-${short(SHA)}`]]);
    expect(host.moves).toHaveLength(1);
    expect(host.head).toBe(SHA);
    // It re-checked and carried on: the recipe's step ran, once.
    expect(ran()).toHaveLength(1);
    expect(job().deploy).toMatchObject({ state: 'done', realigning: false, diagnosis: null, error: null });
    // What ran, and its result, are on the job.
    expect(job().deploy?.realigns).toHaveLength(1);
    expect(job().deploy?.realigns?.[0]).toMatchObject({ host: 'pi5', to: SHA, ok: true });
    expect(job().deploy?.realigns?.[0]?.commands).toHaveLength(2);
    expect(job().deploy?.realigns?.[0]?.commands[0]).toBe(`git push pi5:${CHECKOUT} ${SHA}:refs/ariadne/realign-${short(SHA)}`);
    expect(job().deploy?.realigns?.[0]?.result).toContain(`moved main on pi5 from ${short(live)} to ${short(SHA)}`);
    expect(waitsOnYou(job())).toBe(false);
  });

  it('an installed copy (updatesByRelease): a merged job of a restart-self recipe makes no card, and ships in the next release', async () => {
    repoSettings({ name: 'ariadne', deployAfterMerge: 'card', askOnStartup: false, deploy: RESTART });
    seedAtPr('merged');
    prs = { [PR]: { state: 'MERGED', sha: SHA } };
    const runner = await start({ updatesByRelease: true });
    await runner.watchPrs();
    expect(job('merged').deploy).toMatchObject({ state: 'none', steps: [], byRelease: true });
    expect(deployStatus(job('merged'))).toBe('Merged. Ships in the next release: this app is installed, so it updates from releases, not from a restart.');
    expect(waitsOnYou(job('merged'))).toBe(false);
  });

  it('a copy run from a checkout still gets the restart card (updatesByRelease off)', async () => {
    repoSettings({ name: 'ariadne', deployAfterMerge: 'card', askOnStartup: false, deploy: RESTART });
    seedAtPr('merged');
    prs = { [PR]: { state: 'MERGED', sha: SHA } };
    const runner = await start({ restartApp: () => undefined });
    await runner.watchPrs();
    expect(deployQuestion(job('merged').deploy as Deploy)).toBe(`Restart ARIADNE with ${SHORT}?`);
  });

  it('restart-self waits while a step is running, starting no queued job, then restarts once, with the deploy already done', async () => {
    repoSettings({ name: 'ariadne', deployAfterMerge: 'card', askOnStartup: false, deploy: RESTART });
    seedAtPr('merged');
    prs = { [PR]: { state: 'MERGED', sha: SHA } };
    const restarts: { checkout: string; deploy: string | undefined }[] = [];
    const runner = await start(
      {
        restartPollMs: 50,
        restartApp: (checkout) => restarts.push({ checkout, deploy: job('merged').deploy?.state }),
      },
      { understand: [{ sleepMs: 60_000 }] },
    );
    await addJob(runner);
    await until('job-1 running', () => job().running && runsOf('understand').length === 1);

    await runner.watchPrs();
    expect(deployQuestion(job('merged').deploy as Deploy)).toBe(`Restart ARIADNE with ${SHORT}?`);
    expect(runner.dispatch('merged', { type: 'DeployAnswered', choice: 'yes' })).toBeNull();
    await until('the restart to wait on the running step', () => job('merged').deploy?.waitingFor === 1);
    expect(deployStatus(job('merged'))).toContain('Waiting for 1 running step to finish before restarting');

    // Meanwhile a new job is queued, not started.
    await runner.add({ id: 'job-3', request: 'Another change', kind: 'build', repoPath: repo });
    await new Promise((r) => setTimeout(r, 400));
    expect(restarts).toEqual([]);
    expect(job('job-3').stage).toBe('queued');

    // Once no step is running, it restarts, once, from the repo's checkout, with the deploy recorded as done first.
    expect(runner.dispatch('job-1', { type: 'Cancel' })).toBeNull();
    await until('the restart', () => restarts.length > 0);
    await new Promise((r) => setTimeout(r, 300));
    expect(restarts).toEqual([{ checkout: repo, deploy: 'done' }]);
    expect(job('merged').deploy?.steps).toEqual([{ line: 'restart', state: 'ok', output: null }]);
    expect(job('job-3').stage).toBe('queued');
  });

  it('another deploy ending while restart-self waits does not let a queued job start', async () => {
    // The other deploy is another repo's (say neuro's): deploys of one checkout wait for each other, so one in
    // ARIADNE's own checkout would queue behind the restart.
    const other = join(root, 'other-repo');
    mkdirSync(other);
    const otherGit = (...args: string[]): string => execFileSync('git', args, { cwd: other, encoding: 'utf8' }).trim();
    otherGit('init', '-q', '-b', 'main');
    otherGit('config', 'user.email', 'test@example.invalid');
    otherGit('config', 'user.name', 'Test');
    otherGit('commit', '-q', '--allow-empty', '-m', 'start');
    const otherSha = otherGit('rev-parse', 'HEAD');
    writeFileSync(join(other, 'record.cjs'), readFileSync(join(repo, 'record.cjs')));
    const settings = (otherConfig: object): void => {
      mkdirSync(join(root, 'data'), { recursive: true });
      writeFileSync(
        join(root, 'data', 'repos.json'),
        JSON.stringify({ [repo]: { name: 'ariadne', deployAfterMerge: 'card', askOnStartup: false, deploy: RESTART }, [other]: otherConfig }),
      );
    };
    settings({ name: 'neuro', deployAfterMerge: 'off' });
    seedAtPr('merged');
    seedAtPr('other', { prUrl: `${PR}5`, repoPath: other });
    prs = { [PR]: { state: 'MERGED', sha: SHA } };
    const restarts: string[] = [];
    const runner = await start({ restartPollMs: 50, restartApp: (checkout) => restarts.push(checkout) }, { understand: [{ sleepMs: 60_000 }] });
    await addJob(runner);
    await until('job-1 running', () => job().running && runsOf('understand').length === 1);

    await runner.watchPrs();
    expect(runner.dispatch('merged', { type: 'DeployAnswered', choice: 'yes' })).toBeNull();
    await until('the restart to wait on the running step', () => job('merged').deploy?.waitingFor === 1);

    // Meanwhile another merged job's ordinary deploy runs and ends (its recipe read now, from the changed settings).
    settings({ name: 'neuro', deployAfterMerge: 'auto', deploy: recipe(RECORD) });
    expect(runner.dispatch('other', { type: 'PrMerged', sha: otherSha })).toBeNull();
    await until('the other deploy to finish', () => job('other').deploy?.state === 'done');
    expect(existsSync(join(other, 'ran.txt'))).toBe(true);

    // restart-self is still waiting, so a new job must stay queued.
    expect(job('merged').deploy?.state).toBe('running');
    await runner.add({ id: 'job-3', request: 'Another change', kind: 'build', repoPath: repo });
    await new Promise((r) => setTimeout(r, 400));
    expect(restarts).toEqual([]);
    expect(job('job-3').stage).toBe('queued');
  });

  it('two merges of one repo seen in the same round never run their recipes at once in its checkout', async () => {
    // A step that notes if another deploy is mid-run in the same checkout.
    writeFileSync(
      join(repo, 'slow.cjs'),
      "const fs = require('fs'); if (fs.existsSync('busy')) fs.appendFileSync('overlap.txt', process.argv[2] + '\\n'); fs.writeFileSync('busy', ''); setTimeout(() => fs.rmSync('busy'), 1500);\n",
    );
    repoSettings({ deployAfterMerge: 'auto', deploy: recipe({ name: 'slow', type: 'run', command: 'node slow.cjs <sha>' }) });
    // A second real commit: the checkout's own HEAD, ahead of the trunk.
    const OTHER = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    seedAtPr('job-1');
    seedAtPr('job-2', { prUrl: `${PR}8` });
    prs = { [PR]: { state: 'MERGED', sha: SHA }, [`${PR}8`]: { state: 'MERGED', sha: OTHER } };
    const runner = await start();
    await runner.watchPrs();
    await until('both deploys to end', () => ['job-1', 'job-2'].every((id) => ['done', 'failed'].includes(job(id).deploy?.state ?? '')));
    expect(existsSync(join(repo, 'overlap.txt'))).toBe(false);
  });

  describe('a held restart', () => {
    /** The checkout's own HEAD: a commit after the trunk's (SHA), as an app run from a newer commit has. */
    const head = (): string => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    /** job-1 running understand (it sleeps a minute), and `merged` at its PR, then merged with an auto restart. */
    async function heldBy(extra: Partial<RunnerOptions> = {}, sha = SHA): Promise<{ runner: Runner; restarts: string[] }> {
      repoSettings({ name: 'ariadne', deployAfterMerge: 'auto', askOnStartup: false, deploy: RESTART });
      seedAtPr('merged');
      const restarts: string[] = [];
      const runner = await start({ restartPollMs: 50, restartApp: (checkout) => restarts.push(checkout), ...extra }, { understand: [{ sleepMs: 60_000 }] });
      await addJob(runner);
      await until('job-1 running', () => job().running && runsOf('understand').length === 1);
      expect(runner.dispatch('merged', { type: 'PrMerged', sha })).toBeNull();
      return { runner, restarts };
    }

    it.each([
      ['that very commit', () => SHA],
      ['a later commit', head],
    ])('for a commit ARIADNE already runs (it runs %s) ends done at once: no hold, no restart', async (_, running) => {
      const { runner, restarts } = await heldBy({ runningCommit: running() });
      await until('the deploy to end', () => job('merged').deploy?.state === 'done');
      expect(job('merged').deploy).toMatchObject({ alreadyRunning: true, waitingFor: null });
      expect(deployStatus(job('merged'))).toBe(`ARIADNE already runs ${SHORT}: no restart needed.`);
      expect(runner.restartHeld()).toBe(false);
      // The queue isn't held: a new job starts at once, alongside job-1.
      await runner.add({ id: 'job-3', request: 'Another change', kind: 'build', repoPath: repo });
      await until('job-3 to start', () => job('job-3').running);
      await new Promise((r) => setTimeout(r, 200));
      expect(restarts).toEqual([]);
    });

    it('for an older commit than the one ARIADNE runs from, still holds and restarts', async () => {
      // The app runs the trunk's commit; the merge is the newer HEAD.
      const { runner, restarts } = await heldBy({ runningCommit: SHA }, head());
      await until('the hold', () => job('merged').deploy?.waitingFor === 1);
      expect(runner.restartHeld()).toBe(true);
      expect(runner.dispatch('job-1', { type: 'Cancel' })).toBeNull();
      await until('the restart', () => restarts.length === 1);
    });

    it('Not now ends the hold: queued jobs start, no restart follows, and Deploy now runs it later', async () => {
      const { runner, restarts } = await heldBy();
      await until('the hold', () => job('merged').deploy?.waitingFor === 1);
      await runner.add({ id: 'job-3', request: 'Another change', kind: 'build', repoPath: repo });
      await new Promise((r) => setTimeout(r, 300));
      expect(job('job-3').stage).toBe('queued');

      expect(runner.dispatch('merged', { type: 'DeployAnswered', choice: 'not-now' })).toBeNull();
      expect(job('merged').deploy).toMatchObject({ state: 'not-now', waitingFor: null, heldSince: null });
      expect(runner.restartHeld()).toBe(false);
      expect(waitsOnYou(job('merged'))).toBe(false);
      await until('job-3 to start', () => job('job-3').running);

      // Every step ends: nothing restarts, since the restart was put off.
      runner.dispatch('job-1', { type: 'Cancel' });
      runner.dispatch('job-3', { type: 'Cancel' });
      await new Promise((r) => setTimeout(r, 400));
      expect(restarts).toEqual([]);
      expect(job('merged').deploy?.state).toBe('not-now');

      // Deploy now runs the recipe again, and with nothing running, restarts.
      expect(runner.dispatch('merged', { type: 'DeployAnswered', choice: 'yes' })).toBeNull();
      await until('the restart', () => restarts.length === 1);
      expect(job('merged').deploy?.state).toBe('done');
    });

    it('Not now is refused unless the restart is held for running steps', async () => {
      const { runner } = await heldBy();
      await until('the hold', () => job('merged').deploy?.waitingFor === 1);
      expect(runner.dispatch('job-1', { type: 'DeployAnswered', choice: 'not-now' })).not.toBeNull();
      expect(runner.restartNow('job-1')).toBe("this job's restart isn't waiting for running steps");
    });

    it('Restart now stops each running step as a stop does, restarts, and the job resumes its own session after', async () => {
      const { runner, restarts } = await heldBy();
      await until('the hold', () => job('merged').deploy?.waitingFor === 1);
      const session = job().stepSessionId;
      expect(session).not.toBeNull();
      const worktree = (stores[0] as Store).getWorkspace('job-1')?.worktree as string;
      writeFileSync(join(worktree, 'half-done.txt'), 'uncommitted work\n');

      // Refused while a PR is being opened: nothing is stopped.
      const store = stores[0] as Store;
      seedAtPr('opening', { prUrl: null });
      store.saveJob({ ...(store.getJob('opening') as Job), stage: 'pr', step: 'open-pr', running: true });
      expect(runner.restartNow('merged')).toBe(OPENING_PR_REFUSAL);
      expect(job().running).toBe(true);
      store.saveJob({ ...(store.getJob('opening') as Job), step: null, running: false, stage: 'done', closed: { reason: 'test' } });

      const understandRuns = runsOf('understand').length;
      expect(runner.restartNow('merged')).toBeNull();
      expect(job()).toMatchObject({ running: false, step: 'understand', stepSessionId: session, stopped: { reason: STOPPED_FOR_RESTART } });
      expect(waitItems(job()).map((i) => i.kind)).toEqual(['stopped']);
      expect(store.unfinishedRuns().filter((r) => r.jobId === 'job-1')).toEqual([]);
      expect(store.runsFor('job-1').at(-1)?.outcome).toBe('stopped');
      await until('the restart', () => restarts.length === 1);
      expect(job('merged').deploy?.state).toBe('done');

      // The killed claude's end changes nothing: no failure, no next step.
      await new Promise((r) => setTimeout(r, 1500));
      expect(job()).toMatchObject({ running: false, step: 'understand', stopped: { reason: STOPPED_FOR_RESTART } });
      expect(runsOf('understand')).toHaveLength(understandRuns);
      expect(readFileSync(join(worktree, 'half-done.txt'), 'utf8')).toBe('uncommitted work\n');

      // The app comes back on the same store: the job stays stopped, as it was (no AppRestarted), in a repo that
      // would resume a step left running.
      for (const r of runners.splice(0)) r.stop();
      const again = await start({}, { understand: [{ sleepMs: 60_000 }] });
      await new Promise((r) => setTimeout(r, 500));
      expect(job()).toMatchObject({ running: false, stopped: { reason: STOPPED_FOR_RESTART } });
      expect(runsOf('understand')).toHaveLength(understandRuns);

      expect(again.dispatch('job-1', { type: 'Resume' })).toBeNull();
      await until('understand to resume', () => runsOf('understand').length === understandRuns + 1);
      expect(runsOf('understand').at(-1)).toMatchObject({ resume: true, sessionId: session });
      expect(existsSync(join(worktree, 'half-done.txt'))).toBe(true);
    });

    describe('Force restart now', () => {
      /** `merged` is merged with a restart deploy that asks; job-1 runs understand unless `others` is false. */
      async function askedBy(others = true): Promise<{ runner: Runner; restarts: string[]; notes: string[] }> {
        repoSettings({ name: 'ariadne', deployAfterMerge: 'card', askOnStartup: false, deploy: RESTART });
        seedAtPr('merged');
        const restarts: string[] = [];
        const notes: string[] = [];
        const runner = await start(
          { restartPollMs: 50, restartApp: (checkout) => restarts.push(checkout), notify: (_id, text) => notes.push(text) },
          { understand: [{ sleepMs: 60_000 }] },
        );
        if (others) {
          await addJob(runner);
          await until('job-1 running', () => job().running && runsOf('understand').length === 1);
        }
        expect(runner.dispatch('merged', { type: 'PrMerged', sha: SHA })).toBeNull();
        await until('the card', () => job('merged').deploy?.state === 'asking');
        return { runner, restarts, notes };
      }
      const opening = (): void => {
        const store = stores[0] as Store;
        seedAtPr('opening', { prUrl: null });
        store.saveJob({ ...(store.getJob('opening') as Job), stage: 'pr', step: 'open-pr', running: true });
      };

      it("stops another job's step once restart-self is reached, and restarts without waiting for it", async () => {
        const { runner, restarts } = await askedBy();
        expect(runner.dispatch('merged', { type: 'DeployAnswered', choice: 'yes', force: true })).toBeNull();
        await until('the restart', () => restarts.length === 1);
        expect(job()).toMatchObject({ running: false, step: 'understand', stopped: { reason: STOPPED_FOR_RESTART } });
        expect((stores[0] as Store).unfinishedRuns().filter((r) => r.jobId === 'job-1')).toEqual([]);
        expect((stores[0] as Store).runsFor('job-1').at(-1)?.outcome).toBe('stopped');
        expect(job('merged').deploy?.state).toBe('done');
      });

      it('without force the other step is left alone and the restart waits for it, as before', async () => {
        const { runner, restarts } = await askedBy();
        expect(runner.dispatch('merged', { type: 'DeployAnswered', choice: 'yes' })).toBeNull();
        await until('the hold', () => job('merged').deploy?.waitingFor === 1);
        await new Promise((r) => setTimeout(r, 300));
        expect(job().running).toBe(true);
        expect(restarts).toEqual([]);
        runner.dispatch('job-1', { type: 'Cancel' });
        await until('the restart', () => restarts.length === 1);
      });

      it('with no other step running nothing is stopped and the restart goes ahead', async () => {
        const { runner, restarts, notes } = await askedBy(false);
        expect(runner.dispatch('merged', { type: 'DeployAnswered', choice: 'yes', force: true })).toBeNull();
        await until('the restart', () => restarts.length === 1);
        expect(job('merged').deploy?.state).toBe('done');
        expect(notes.filter((n) => n.includes('Force restart now') || n.includes('stopped for'))).toEqual([]);
      });

      it("while another job's PR is being opened, stops nothing, says why, and restarts once that step ends", async () => {
        const { runner, restarts, notes } = await askedBy();
        opening();
        expect(runner.dispatch('merged', { type: 'DeployAnswered', choice: 'yes', force: true })).toBeNull();
        await until('the notice', () => notes.some((n) => n.includes(OPENING_PR_REFUSAL)));
        await new Promise((r) => setTimeout(r, 300));
        expect(job().running).toBe(true);
        expect(job('merged').deploy?.waitingFor).toBeGreaterThan(0);
        expect(restarts).toEqual([]);
        // The step ends: the held block's Force restart now is available again, and the restart still waits normally.
        const store = stores[0] as Store;
        store.saveJob({ ...(store.getJob('opening') as Job), step: null, running: false, stage: 'done', closed: { reason: 'test' } });
        runner.dispatch('job-1', { type: 'Cancel' });
        await until('the restart', () => restarts.length === 1);
      });

      describe("Restart to install's hold ('update')", () => {
        it("stops the running step, resolves the wait, and returns null", async () => {
          const runner = await start({ restartPollMs: 50 }, { understand: [{ sleepMs: 60_000 }] });
          await addJob(runner);
          await until('job-1 running', () => job().running && runsOf('understand').length === 1);
          const counts: number[] = [];
          const waited = runner.restartWhenIdle('update', (n) => counts.push(n));
          expect(counts).toEqual([1]);
          expect(runner.restartNow('update')).toBeNull();
          await waited;
          expect(job()).toMatchObject({ running: false, step: 'understand', stopped: { reason: STOPPED_FOR_RESTART } });
          expect((stores[0] as Store).runsFor('job-1').at(-1)?.outcome).toBe('stopped');
          runner.releaseHold('update');
        });

        it("is refused when Restart to install isn't holding, and stops nothing", async () => {
          const runner = await start({ restartPollMs: 50 }, { understand: [{ sleepMs: 60_000 }] });
          await addJob(runner);
          await until('job-1 running', () => job().running && runsOf('understand').length === 1);
          expect(runner.restartNow('update')).toBe("Restart to install isn't waiting for running steps");
          expect(job().running).toBe(true);
        });

        it('is refused with the PR reason while a PR is being opened, and stops nothing', async () => {
          const runner = await start({ restartPollMs: 50 }, { understand: [{ sleepMs: 60_000 }] });
          await addJob(runner);
          await until('job-1 running', () => job().running && runsOf('understand').length === 1);
          opening();
          const waited = runner.restartWhenIdle('update', () => {});
          expect(runner.restartNow('update')).toBe(OPENING_PR_REFUSAL);
          expect(job().running).toBe(true);
          expect(job('opening').running).toBe(true);
          runner.releaseHold('update');
          void waited.catch(() => {});
        });
      });
    });

    it("a retry writes its own log, and the job's log is the retry's from its start, even while held", async () => {
      repoSettings({ name: 'ariadne', deployAfterMerge: 'auto', askOnStartup: false, deploy: recipe({ name: 'fail', type: 'run', command: 'node fail.cjs' }, { name: 'restart', type: 'restart-self' }) });
      seedAtPr('merged');
      const restarts: string[] = [];
      const runner = await start({ restartPollMs: 50, restartApp: (c) => restarts.push(c) }, { understand: [{ sleepMs: 60_000 }] });
      await addJob(runner);
      await until('job-1 running', () => job().running);
      runner.dispatch('merged', { type: 'PrMerged', sha: SHA });
      await until('the deploy to fail', () => job('merged').deploy?.state === 'failed');
      const first = job('merged').deploy?.log as string;
      const firstText = readFileSync(first, 'utf8');
      expect(deployFailedLine(job('merged').deploy as Deploy)).toBe('Deploy failed: fail: exit 4: boom: the deploy broke');
      expect(waitItems(job('merged')).map((i) => waitLabel(i))).toEqual(['Deploy failed: fail: exit 4: boom: the deploy broke']);

      writeFileSync(join(repo, 'fail.cjs'), 'process.exit(0);\n');
      expect(runner.dispatch('merged', { type: 'DeployAnswered', choice: 'yes' })).toBeNull();
      await until('the retry to hold', () => job('merged').deploy?.waitingFor === 1);
      const second = job('merged').deploy?.log as string;
      expect(second).not.toBe(first);
      expect(readFileSync(first, 'utf8')).toBe(firstText);
      expect(readFileSync(second, 'utf8')).toContain('ran fail');
      expect(deployLogOf(join(root, 'data'), job('merged'))).toEqual({ path: resolve(second) });
      // Once it succeeds the failure is gone from the job and Waiting on you.
      runner.dispatch('job-1', { type: 'Cancel' });
      await until('the restart', () => restarts.length === 1);
      expect(waitsOnYou(job('merged'))).toBe(false);
    });

    it("keep going starts nothing while a merge's restart is held, and looks again once the hold ends without a restart", async () => {
      const other = join(root, 'other-repo');
      repoSettings({ name: 'ariadne', deployAfterMerge: 'auto', askOnStartup: false, deploy: RESTART });
      mkdirSync(join(root, 'data', 'projects'), { recursive: true });
      writeFileSync(
        join(root, 'data', 'projects', 'p.json'),
        JSON.stringify({
          name: 'P',
          goal: 'Prove the hold',
          phases: [
            { name: 'One', jobs: [{ id: 'A', request: 'Do A', repo: 'ariadne', doneWhen: 'A' }] },
            { name: 'Two', jobs: [{ id: 'B', request: 'Do B', repo: 'other', dependsOn: ['A'], doneWhen: 'B' }] },
          ],
        }),
      );
      seedAtPr('merged', { project: { project: 'P', plannedId: 'A' } });
      prs = { [PR]: { state: 'MERGED', sha: SHA } };
      const added: string[] = [];
      let projects: Projects | null = null;
      const restarts: string[] = [];
      const runner = await start(
        { restartPollMs: 50, restartApp: (c) => restarts.push(c), onChange: () => void projects?.tick(), onHoldEnded: () => void projects?.tick() },
        { understand: [{ sleepMs: 60_000 }] },
      );
      const store = stores[0] as Store;
      projects = new Projects({
        dataDir: join(root, 'data'),
        store,
        repos: () => [
          { name: 'ariadne', path: repo },
          { name: 'other', path: other },
        ],
        held: () => runner.restartHeld(),
        newId: () => 'job-b',
        add: async (input) => {
          added.push(input.project?.plannedId ?? '?');
          // Saved as ended, so the runner never tries to start it in a repo that isn't there.
          const saved = { ...createJob({ ...input, baseBranch: 'main' }, new Date().toISOString()), stage: 'done' as const, closed: { reason: 'test' } };
          store.saveJob(saved);
          return saved;
        },
      });
      store.setKeepGoing('P', true, new Date().toISOString());
      await addJob(runner);
      await until('job-1 running', () => job().running);
      await projects.tick();
      expect(added).toEqual([]);

      // The PR watch sees the merge: B is offered and the restart is planned in the same moment. The hold comes first.
      await runner.watchPrs();
      expect(runner.restartHeld()).toBe(true);
      expect(projects.view('P')?.phases[1]?.jobs[0]?.state).toBe('offered');
      await until('the hold', () => job('merged').deploy?.waitingFor === 1);
      await new Promise((r) => setTimeout(r, 300));
      await projects.tick();
      expect(added).toEqual([]);

      // Not now: the hold ends with no restart, and keep going looks again by itself.
      expect(runner.dispatch('merged', { type: 'DeployAnswered', choice: 'not-now' })).toBeNull();
      await until('keep going to add B', () => added.length === 1);
      expect(added).toEqual(['B']);
      expect(restarts).toEqual([]);
    });

    it('after the restart the hold stays until the app quits, so keep going adds nothing either', async () => {
      const { runner, restarts } = await heldBy();
      await until('the hold', () => job('merged').deploy?.waitingFor === 1);
      runner.dispatch('job-1', { type: 'Cancel' });
      await until('the restart', () => restarts.length === 1);
      expect(runner.restartHeld()).toBe(true);
    });

    it('a deploy card asking holds nothing', async () => {
      repoSettings({ name: 'ariadne', deployAfterMerge: 'card', askOnStartup: false, deploy: RESTART });
      seedAtPr('merged');
      const runner = await start({ restartPollMs: 50, restartApp: () => {} });
      runner.dispatch('merged', { type: 'PrMerged', sha: SHA });
      expect(job('merged').deploy?.state).toBe('asking');
      expect(runner.restartHeld()).toBe(false);
    });
  });

  it('restart-self in the dev host (no restartApp) fails with why and waits', async () => {
    repoSettings({ deployAfterMerge: 'auto', deploy: RESTART });
    seedAtPr('job-1');
    const runner = await start();
    expect(runner.dispatch('job-1', { type: 'PrMerged', sha: SHA })).toBeNull();
    await until('the deploy to fail', () => job().deploy?.state === 'failed');
    expect(job().deploy?.steps[0]?.output).toContain('restart-self runs only in the app');
    expect(waitsOnYou(job())).toBe(true);
  });
});

describe('the model and effort on each run', () => {
  const steps = (): [string, string | null, string | null][] => logged().filter((l) => l.decision === undefined).map((r) => [r.step, r.model, r.effort]);

  it("saved settings that change one step change only that step's command line (checks 3 and 7)", async () => {
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, 'data', 'models.json'), JSON.stringify({ review: { model: 'sonnet', effort: 'low' } }));
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ write: { 'greet.txt': 'hi' } }], review: [{ write: findings(0) }] });
    await addJob(runner);
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(steps()).toEqual([
      ['understand', 'sonnet', 'medium'],
      ['build', 'sonnet', 'high'],
      ['review', 'sonnet', 'low'],
    ]);
  });

  it("comes only from the app's settings, whatever the environment or ~/.claude/settings.json name (check 4)", async () => {
    // A user settings file like Nick's (Opus 1M, a per-model effort override), and the model variable claude also reads.
    const home = join(root, 'home');
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({ model: 'opus[1m]', effortLevel: 'medium', modelSettings: { 'claude-opus-5-5': { effortLevel: 'high' } } }),
    );
    const runner = await startRunner(
      { understand: [{ write: BRIEF_NO }], build: [{ write: { 'greet.txt': 'hi' } }], review: [{ write: findings(0) }] },
      { env: { HOME: home, USERPROFILE: home, ANTHROPIC_MODEL: 'opus[1m]', CLAUDE_CODE_EFFORT_LEVEL: 'max' } },
    );
    await addJob(runner);
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(steps()).toEqual([
      ['understand', 'sonnet', 'medium'],
      ['build', 'sonnet', 'high'],
      ['review', 'opus', 'high'],
    ]);
    expect(steps().some(([, model]) => model?.includes('[1m]'))).toBe(false);
  });

  it('a hard job runs build and fix on Opus, high, and its other steps as the settings say (check 9)', async () => {
    const runner = await startRunner({
      understand: [{ write: BRIEF_NO }],
      build: [{ write: { 'greet.txt': 'hi' } }],
      review: [{ write: findings(1) }],
      fix: [{ write: { 'greet.txt': 'hi there' } }],
      recheck: [{ write: findings(0) }],
    });
    await runner.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo, hard: true });
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(steps()).toEqual([
      ['understand', 'sonnet', 'medium'],
      ['build', 'opus', 'high'],
      ['review', 'opus', 'high'],
      ['fix', 'opus', 'high'],
      ['recheck', 'sonnet', 'medium'],
    ]);
  });

  it('a step failing twice on Sonnet offers Retry on Opus, which runs it with Opus, high (checks 12 and 13)', async () => {
    const runner = await startRunner({
      understand: [{ write: BRIEF_NO }],
      build: [{ fail: 'it broke' }, { fail: 'it broke again' }, { write: { 'greet.txt': 'hi' } }],
      review: [{ sleepMs: 60_000 }],
    });
    await addJob(runner);
    await until('the first stop', () => jobOf().stopped !== null);
    expect(waitItems(jobOf())).toContainEqual(expect.objectContaining({ kind: 'stopped' }));
    expect(waitItems(jobOf()).some((w) => w.kind === 'stopped' && w.retryOnOpus)).toBe(false);
    expect(runner.dispatch('job-1', { type: 'Resume' })).toBeNull();
    await until('the second stop', () => jobOf().stopped !== null && (jobOf().stepFailures ?? []).length === 2);
    expect(jobOf().stepFailures).toEqual([
      { step: 'build', model: 'sonnet' },
      { step: 'build', model: 'sonnet' },
    ]);
    expect(waitItems(jobOf())).toContainEqual(expect.objectContaining({ kind: 'stopped', retryOnOpus: true }));
    expect(runner.dispatch('job-1', { type: 'RetryOnOpus' })).toBeNull();
    await until('the review', () => jobOf().step === 'review');
    const builds = runsOf('build');
    expect(builds.map((b) => [b.model, b.effort])).toEqual([
      ['sonnet', 'high'],
      ['sonnet', 'high'],
      ['opus', 'high'],
    ]);
    // In the build's own session, as Resume does.
    expect(builds[2]).toMatchObject({ resume: true, sessionId: builds[0]?.sessionId });
  });
});

describe('triage: an answer, a small change or a hand off', () => {
  const FINDING = '# Finding\nSummary: 42 members are on the old plan\n\n## Asked\nHow many?\n\n## Found\n42.\n\n## Evidence\nND-7\n\n## Suggested reply\nThere are 42.\n\n## Still unknown\nNothing.\n';
  const HANDOFF = 'Summary: A new billing module\nLimit: more than one repo\n\n## Where\nbilling/\n\n## What\'s involved\nA lot.\n\n## Suggested approach\nSplit it.\n\n## Why it\'s too big\nTwo repos.\n\n## Branch\n(the agent guessed this)\n';

  /** A fake twg: the finding's writes are recorded with their arguments, every read answers as twg does. */
  const twg = () => {
    const calls: { command: string; args: string[] }[] = [];
    const jiraExec: Exec = async (file, args, opts) => {
      if (file !== 'twg') return realExec(file, args, opts);
      const command = args.slice(0, args.findIndex((a) => a.startsWith('-'))).join(' ');
      calls.push({ command, args });
      if (command === 'user get') return { code: 0, stdout: JSON.stringify({ data: { accountId: 'acc-nick', name: 'Nick Ward' } }), stderr: '' };
      if (command === 'jira workitem comment create') return { code: 0, stdout: JSON.stringify({ data: { id: '55' } }), stderr: '' };
      if (command === 'jira workitem comment query') return { code: 0, stdout: JSON.stringify({ data: [{ id: '55', created: new Date().toISOString(), jsdPublic: false }] }), stderr: '' };
      const issue = { key: 'ND-7', status: { name: 'In Progress' }, assignee: { accountId: 'acc-nick' }, issuelinks: [{ inwardIssue: { key: 'NT-9' } }] };
      return { code: 0, stdout: JSON.stringify({ data: command.startsWith('jira workitem get') ? [issue] : {} }), stderr: '' };
    };
    return { jiraExec, calls, created: () => calls.filter((c) => c.command === 'jira workitem comment create') };
  };
  const addTicket = (r: Runner, kind: 'ticket' | 'investigate' = 'ticket') =>
    r.add(
      kind === 'ticket'
        ? { id: 'job-1', request: 'Read ND-7 and answer it', kind, ticketKey: 'ND-7', repoPath: repo }
        : { id: 'job-1', request: 'Read ND-7 and find the repo', kind, ticketKey: 'ND-7', repoPath: '', baseBranch: '' },
    );
  const branchLog = (): string => execFileSync('git', ['log', 'work-loop/job-1', '-1', '--format=%s'], { cwd: repo }).toString().trim();
  const sevenFiles = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`src/f${i}.txt`, `line ${i}\n`]));

  it('a non-code ticket ends in finding.md, shown on the job, and posts as a comment on ND only after its card is answered (checks 1, 2 and 3)', async () => {
    const t = twg();
    const runner = await startRunner({ understand: [{ write: { '.work-loop/finding.md': FINDING } }] }, { exec: t.jiraExec });
    await addTicket(runner);
    await until('the job answered', () => jobOf().outcome?.kind === 'answer');
    expect(jobOf().stage).toBe('done');
    expect(jobOf().closed).toBeNull();
    expect(jobOf().outcome?.summary).toBe('42 members are on the old plan');
    // finding.md is among the files the job screen shows.
    expect(SHOWN_HANDOVER).toContain('finding.md');

    // The claim's writes come first, in order: skip them. Nothing is posted meanwhile.
    await until('the claim drafted', () => jobOf().jiraWrites.some((w) => w.id === 'claim-1'));
    for (const id of ['claim-1', 'claim-2']) {
      await until(`${id} next`, () => jobOf().jiraWrites.find((w) => w.id === id)?.state === 'proposed');
      expect(runner.dispatch('job-1', { type: 'JiraWriteSkipped', id })).toBeNull();
    }
    await until('the finding drafted', () => jobOf().jiraWrites.some((w) => w.id === 'finding-1'));
    expect(jobOf().jiraWrites.filter((w) => w.id.startsWith('finding-')).map((w) => `${w.kind} ${w.ticket} ${w.state}`)).toEqual([
      'comment ND-7 proposed',
      'internal-note NT-9 proposed',
      'labs NT-9 proposed',
    ]);
    expect(waitsOnYou(jobOf())).toBe(true);
    // The card carries the exact finding text, editable; nothing has been posted.
    expect(jobOf().jiraWrites.find((w) => w.id === 'finding-1')?.value).toBe(FINDING.trim());
    expect(t.created()).toEqual([]);

    // One press posts the ND comment: ordinary, not internal, from a file.
    expect(runner.dispatch('job-1', { type: 'JiraWriteApproved', id: 'finding-1' })).toBeNull();
    await until('the comment written', () => jobOf().jiraWrites.find((w) => w.id === 'finding-1')?.state === 'done');
    expect(t.created()).toHaveLength(1);
    expect(t.created()[0]?.args).toContain('ND-7');
    expect(t.created()[0]?.args).not.toContain('--internal');
    // The NT note is the next card, and only an internal note, read back as internal.
    expect(t.created()).toHaveLength(1);
    expect(runner.dispatch('job-1', { type: 'JiraWriteApproved', id: 'finding-2' })).toBeNull();
    await until('the note written', () => jobOf().jiraWrites.find((w) => w.id === 'finding-2')?.state === 'done');
    expect(t.created()).toHaveLength(2);
    expect(t.created()[1]?.args).toContain('NT-9');
    expect(t.created()[1]?.args).toContain('--internal');
    expect(jobOf().jiraWrites.find((w) => w.id === 'finding-2')?.result).toContain('read back as internal');
  });

  it('a skipped finding card writes nothing', async () => {
    const t = twg();
    const runner = await startRunner({ understand: [{ write: { '.work-loop/finding.md': FINDING } }] }, { exec: t.jiraExec });
    await addTicket(runner);
    await until('the claim drafted', () => jobOf().jiraWrites.some((w) => w.id === 'claim-1'));
    for (const id of ['claim-1', 'claim-2']) {
      await until(`${id} next`, () => jobOf().jiraWrites.find((w) => w.id === id)?.state === 'proposed');
      runner.dispatch('job-1', { type: 'JiraWriteSkipped', id });
    }
    await until('the finding drafted', () => jobOf().jiraWrites.some((w) => w.id === 'finding-1'));
    for (const id of ['finding-1', 'finding-2', 'finding-3']) runner.dispatch('job-1', { type: 'JiraWriteSkipped', id });
    expect(t.created()).toEqual([]);
    expect(waitsOnYou(jobOf())).toBe(false);
  });

  it('a free-text job ends in a finding that is shown, with no Jira write (check 4)', async () => {
    const t = twg();
    const runner = await startRunner({ understand: [{ write: { '.work-loop/finding.md': FINDING } }] }, { exec: t.jiraExec });
    await runner.add({ id: 'job-1', request: 'why is the report slow?', kind: 'build', repoPath: repo });
    await until('the job answered', () => jobOf().outcome?.kind === 'answer');
    expect(jobOf().jiraWrites).toEqual([]);
    expect(t.calls.filter((c) => c.command.startsWith('jira workitem comment'))).toEqual([]);
    expect(waitsOnYou(jobOf())).toBe(false);
  });

  it('understand ending with handoff.md raises the size card and does not end the job; Carry on removes handoff.md and runs understand again', async () => {
    const runner = await startRunner({ understand: [{ write: { '.work-loop/handoff.md': HANDOFF } }, { write: BRIEF_NO }], build: [{ write: { 'src/a.txt': 'a\n' } }], review: [{ write: findings(0) }] });
    await addJob(runner);
    await until('the size card', () => jobOf().waiting?.kind === 'size-limit');
    expect(jobOf().waiting).toMatchObject({ kind: 'size-limit', after: 'understand', breaches: [], reason: { summary: 'A new billing module', limit: 'more than one repo' } });
    expect(jobOf().stage).toBe('understanding');
    expect(jobOf().outcome ?? null).toBeNull();
    expect(waitsOnYou(jobOf())).toBe(true);
    // Nothing ended, and nothing was removed: the agent's file and the worktree are still there.
    expect(existsSync(join(workspaceOf()?.worktree ?? '', '.work-loop', 'handoff.md'))).toBe(true);
    expect(runsOf('build')).toEqual([]);

    expect(runner.dispatch('job-1', { type: 'SizeCarryOn', by: 'Nick' })).toBeNull();
    await until('understand ran again and the build started', () => runsOf('understand').length === 2 && runsOf('build').length === 1);
    expect(existsSync(join(workspaceOf()?.worktree ?? '', '.work-loop', 'handoff.md'))).toBe(false);
    expect(jobOf().outcome ?? null).toBeNull();
    expect(jobOf().sizeOverrides?.[0]).toMatchObject({ by: 'Nick', after: 'understand', reason: { limit: 'more than one repo' } });
    expect(jobOf().hard ?? false).toBe(false);
  });

  it('Hand off on that card ends the job handed off with its branch name, and removes nothing (check 5)', async () => {
    const runner = await startRunner({ understand: [{ write: { '.work-loop/handoff.md': HANDOFF } }] });
    await addJob(runner);
    await until('the size card', () => jobOf().waiting?.kind === 'size-limit');
    expect(runner.dispatch('job-1', { type: 'SizeHandOff' })).toBeNull();
    await until('handed off with its branch settled', () => jobOf().outcome?.kind === 'handoff' && existsSync(join(workspaceOf()?.worktree ?? '', '.work-loop', 'handoff.md')) && readFileSync(join(workspaceOf()?.worktree ?? '', '.work-loop', 'handoff.md'), 'utf8').includes('No work was started'));
    const job = jobOf();
    expect(job.stage).toBe('done');
    expect(job.closed).toBeNull();
    expect(job.outcome).toMatchObject({ kind: 'handoff', summary: 'A new billing module', limit: 'more than one repo', branch: null });
    // The worktree and the branch are still there: nothing was thrown away.
    expect(existsSync(workspaceOf()?.worktree ?? '')).toBe(true);
    expect(execFileSync('git', ['branch', '--list', 'work-loop/job-1'], { cwd: repo }).toString()).toContain('work-loop/job-1');
    // The app's own Branch section replaces the agent's guess.
    const md = readFileSync(join(workspaceOf()?.worktree ?? '', '.work-loop', 'handoff.md'), 'utf8');
    expect(md).not.toContain('the agent guessed');
    expect(md).toContain('## Where');
  });

  it('a build past the file limit stops before review, with the card; Hand off commits the work and names the branch (checks 5 and 11)', async () => {
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ write: sevenFiles }] });
    await addJob(runner);
    await until('the size card', () => jobOf().waiting?.kind === 'size-limit');
    const w = jobOf().waiting;
    expect(w).toMatchObject({ kind: 'size-limit', after: 'build', breaches: [{ limit: 'files', measure: 7, max: 5 }] });
    expect(jobOf().stage).toBe('building');
    expect(runsOf('review')).toEqual([]);

    expect(runner.dispatch('job-1', { type: 'SizeHandOff' })).toBeNull();
    await until('the branch recorded', () => (jobOf().outcome as { branch?: object | null } | null)?.branch != null);
    const job = jobOf();
    expect(job.outcome).toMatchObject({ kind: 'handoff', limit: '7 files (limit 5)', branch: { name: 'work-loop/job-1' } });
    expect(job.closed).toBeNull();
    expect(branchLog()).toBe('Work in progress, committed by ARIADNE for hand off');
    const md = readFileSync(join(workspaceOf()?.worktree ?? '', '.work-loop', 'handoff.md'), 'utf8');
    expect(md).toContain('Limit: 7 files (limit 5)');
    expect(md).toContain('Branch: work-loop/job-1');
    expect(md).toContain(`Commit: ${(job.outcome as { branch: { sha: string } }).branch.sha}`);
    expect(runsOf('review')).toEqual([]);
  });

  it('Carry on anyway goes on to review and is recorded on the job (check 11)', async () => {
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ write: sevenFiles }], review: [{ write: findings(0) }] });
    await addJob(runner);
    await until('the size card', () => jobOf().waiting?.kind === 'size-limit');
    expect(runner.dispatch('job-1', { type: 'SizeCarryOn', by: 'Nick Ward' })).toBeNull();
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(runsOf('review')).toHaveLength(1);
    expect(jobOf().sizeOverrides).toMatchObject([{ by: 'Nick Ward', after: 'build', breaches: [{ limit: 'files', measure: 7, max: 5 }] }]);
  });

  it('a fix that takes the diff past a limit stops before the re-check (check 11)', async () => {
    const runner = await startRunner({
      understand: [{ write: BRIEF_NO }],
      build: [{ write: Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`src/a${i}.txt`, 'x\n'])) }],
      review: [{ write: findings(1) }],
      fix: [{ write: { 'src/b0.txt': 'y\n', 'src/b1.txt': 'y\n' } }],
      recheck: [{ write: findings(0) }],
    });
    await addJob(runner);
    await until('the size card after the fix', () => jobOf().waiting?.kind === 'size-limit');
    expect(jobOf().waiting).toMatchObject({ kind: 'size-limit', after: 'fix', breaches: [{ limit: 'files', measure: 6, max: 5 }] });
    expect(runsOf('recheck')).toEqual([]);
    runner.dispatch('job-1', { type: 'SizeCarryOn', by: 'you' });
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(runsOf('recheck')).toHaveLength(1);
  });

  it("lock files don't count, and untracked new files do; a diff of exactly 5 files goes straight to review (check 9)", async () => {
    const five = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`src/f${i}.txt`, `${'line\n'.repeat(40)}`]));
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ write: { ...five, 'package-lock.json': 'x\n'.repeat(5000), 'web/dist/app.js': 'y\n'.repeat(900) } }], review: [{ write: findings(0) }] });
    await addJob(runner);
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(jobOf().sizeOverrides ?? []).toEqual([]);
  });

  it("a repo's small and neverSmall in repos.json change the limits (check 10)", async () => {
    repoSettings({ small: { files: 8 } });
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ write: sevenFiles }], review: [{ write: findings(0) }] });
    await addJob(runner);
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
  });

  describe("a project's own limits (Options' Size limits, settings.json) go over the repo's", () => {
    const projectSettings = (text: string): void => {
      mkdirSync(join(root, 'data'), { recursive: true });
      writeFileSync(join(root, 'data', 'settings.json'), text);
    };
    const projectJob = (r: Runner) => r.add({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo, project: { project: 'Alpha', plannedId: 'A1' } });

    it('a job of that project is held to them, its name matched without regard to case (check 9)', async () => {
      projectSettings(JSON.stringify({ sizeLimits: { alpha: { files: 8 } } }));
      const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ write: sevenFiles }], review: [{ write: findings(0) }] });
      await projectJob(runner);
      await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    });

    it('no limit on files lets a 7-file build through; a job with no project is still held to the repo (check 9)', async () => {
      projectSettings(JSON.stringify({ sizeLimits: { Alpha: { files: null } } }));
      const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ write: sevenFiles }], review: [{ write: findings(0) }] });
      await addJob(runner);
      await until('the size card', () => jobOf().waiting?.kind === 'size-limit');
      expect(jobOf().waiting).toMatchObject({ after: 'build', breaches: [{ limit: 'files', measure: 7, max: 5 }] });
    });

    it('a project`s tighter limit stops it, and a settings.json that does not read gives the repo`s limits, never an error', async () => {
      projectSettings(JSON.stringify({ sizeLimits: { Alpha: { files: 3 } } }));
      const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ write: { 'src/a.txt': 'x\n', 'src/b.txt': 'x\n', 'src/c.txt': 'x\n', 'src/d.txt': 'x\n' } }] });
      await projectJob(runner);
      await until('the size card', () => jobOf().waiting?.kind === 'size-limit');
      expect(jobOf().waiting).toMatchObject({ after: 'build', breaches: [{ limit: 'files', measure: 4, max: 3 }] });
    });

    it('garbage in settings.json is the repo`s limits', async () => {
      projectSettings('garbage');
      const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ write: sevenFiles }] });
      await projectJob(runner);
      await until('the size card', () => jobOf().waiting?.kind === 'size-limit');
      expect(jobOf().waiting).toMatchObject({ breaches: [{ limit: 'files', measure: 7, max: 5 }] });
    });
  });

  it('a neverSmall pattern in repos.json trips on a file the defaults would let through', async () => {
    repoSettings({ neverSmall: ['config/prod/*'] });
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ write: { 'config/prod/app.json': '{}\n' } }] });
    await addJob(runner);
    await until('the size card', () => jobOf().waiting?.kind === 'size-limit');
    expect(jobOf().waiting).toMatchObject({ breaches: [{ limit: 'neverSmall', paths: ['config/prod/app.json'] }] });
  });

  it('a malformed limit stops the step with a reason, and the default is not used in its place (check 10)', async () => {
    repoSettings({ small: { files: 0 } });
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }] });
    await addJob(runner);
    await until('the stop', () => jobOf().stopped !== null);
    expect(jobOf().stopped?.reason).toContain('small.files');
    expect(jobOf().stopped?.reason).toContain('Fix it');
  });

  it('a brief whose Files list is over the limit raises the card before the build starts (check 12)', async () => {
    const list = Array.from({ length: 6 }, (_, i) => `- src/f${i}.ts (~10 lines)`).join('\n');
    const brief = { '.work-loop/brief.md': `Outcome: change\nWhy: it is a small fix\nVisible change: no\n\n## Files\n${list}\n`, ...DONE_WHEN };
    const runner = await startRunner({ understand: [{ write: brief }] });
    await addJob(runner);
    await until('the size card', () => jobOf().waiting?.kind === 'size-limit');
    expect(jobOf().waiting).toMatchObject({ kind: 'size-limit', after: 'plan', estimated: true });
    expect(jobOf().triage).toEqual({ outcome: 'change', why: 'it is a small fix' });
    expect(jobOf().planSize?.measure.files).toBe(6);
    expect(runsOf('build')).toEqual([]);
  });

  it('an investigation ends in finding.md or handoff.md as well as found.md (check 7)', async () => {
    const runner = await startRunner({ understand: [{ write: { '.work-loop/finding.md': FINDING } }] });
    await addTicket(runner, 'investigate');
    await until('the investigation answered', () => jobOf().outcome?.kind === 'answer');
    expect(jobOf().closed).toBeNull();
    expect(jobOf().waiting).toBeNull();
  });

  it('an investigation handed off keeps its folder as the record, with no branch (check 7)', async () => {
    const runner = await startRunner({ understand: [{ write: { '.work-loop/handoff.md': HANDOFF } }] });
    await addTicket(runner, 'investigate');
    await until('the size card', () => jobOf().waiting?.kind === 'size-limit');
    expect(jobOf().outcome ?? null).toBeNull();
    expect(runner.dispatch('job-1', { type: 'SizeHandOff' })).toBeNull();
    await until('the investigation handed off', () => jobOf().outcome?.kind === 'handoff');
    await until('HandedOff', () => existsSync(join(workspaceOf()?.worktree ?? '', '.work-loop', 'handoff.md')));
    expect(existsSync(join(workspaceOf()?.worktree ?? '', '.work-loop', 'handoff.md'))).toBe(true);
    expect(jobOf().closed).toBeNull();
  });
});

describe('a hand off is never thrown away', () => {
  it('the 7-day auto-clear leaves handoff.md where the job screen reads it', async () => {
    const HANDOFF = 'Summary: A new billing module\nLimit: more than one repo\n\n## Where\nbilling/\n';
    let now = Date.parse('2026-12-14T09:00:00.000Z');
    const runner = await startRunner({ understand: [{ write: { '.work-loop/handoff.md': HANDOFF } }] }, { now: () => new Date(now).toISOString() });
    await addJob(runner);
    await until('the size card', () => jobOf().waiting?.kind === 'size-limit');
    runner.dispatch('job-1', { type: 'SizeHandOff' });
    const md = (): string => join(runner.worktreeOf('job-1') ?? '', '.work-loop', 'handoff.md');
    await until('handed off, handoff.md written', () => jobOf().outcome?.kind === 'handoff' && existsSync(md()) && readFileSync(md(), 'utf8').includes('## Branch'));
    // Eight days in Done: auto-clear runs with no one choosing.
    now += 8 * 24 * 60 * 60 * 1000;
    runner.dispatch('job-1', { type: 'AutoClear' });
    await runner.settled('job-1');
    // The hand off is the product: the job screen (main.ts reads runner.worktreeOf + SHOWN_HANDOVER) still has it.
    expect(runner.worktreeOf('job-1')).not.toBeNull();
    expect(existsSync(md())).toBe(true);
  });
});

describe('data cards: SQL for a person to run, the result pasted back', () => {
  const READ = 'Database: Techservices\nKind: read\nWhy: count the old members\n\n```sql\nSELECT COUNT(*) FROM dbo.Members WHERE Status = \'Old\'\n```\n';
  const FIX = [
    'Database: Techservices',
    'Kind: fix',
    'Why: archive them',
    '```sql',
    '-- expected: 2',
    "SELECT COUNT(*) FROM dbo.Members WHERE Status = 'Old';",
    "SELECT Id, Status FROM dbo.Members WHERE Status = 'Old';",
    'BEGIN TRAN;',
    "UPDATE dbo.Members SET Status = 'Archived' WHERE Status = 'Old';",
    'IF @@ROWCOUNT <> 2 ROLLBACK TRAN ELSE COMMIT TRAN;',
    '```',
    '',
  ].join('\n');
  const request = (text: string) => ({ write: { '.work-loop/data-request.md': text } });
  const requestFile = (): string => join(workspaceOf()?.worktree ?? '', '.work-loop', 'data-request.md');
  const guards = (text: string): void => {
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, 'data', 'data-guards.json'), text);
  };

  it('a step that writes data-request.md waits on a card; "I ran this" removes the file and resumes the same step with the live-data result (checks 1, 8 and 9)', async () => {
    const runner = await startRunner({ understand: [request(READ), { write: BRIEF_NO }], build: [{ write: { 'src/a.txt': 'a\n' } }], review: [{ write: findings(0) }] });
    await addJob(runner);
    await until('the data card', () => jobOf().waiting?.kind === 'data-request');
    expect(jobOf().waiting).toMatchObject({ kind: 'data-request', request: 'read', database: 'Techservices', why: 'count the old members' });
    expect(waitsOnYou(jobOf())).toBe(true);
    expect(waitItems(jobOf()).map((i) => i.kind)).toEqual(['data-request']);
    // The job screen reads the request with the other handover files.
    expect(SHOWN_HANDOVER).toContain('data-request.md');
    expect(existsSync(requestFile())).toBe(true);
    expect(runsOf('build')).toEqual([]);

    expect(runner.dispatch('job-1', { type: 'DataRan', result: 'Count\n42\njo.bloggs@example.com', by: 'Nick Ward' })).toBeNull();
    await until('understand resumed and the build started', () => runsOf('understand').length === 2 && runsOf('build').length === 1);
    const resumed = runsOf('understand')[1];
    // The same step, on its own session, told it is live data, with the masked rows.
    expect(resumed?.resume).toBe(true);
    expect(resumed?.sessionId).toBe(runsOf('understand')[0]?.sessionId);
    expect(resumed?.prompt).toContain('live data, not test data');
    expect(resumed?.prompt).toContain('Count\n42');
    expect(resumed?.prompt).toContain('[email]');
    expect(resumed?.prompt).not.toContain('jo.bloggs');
    // The file was gone before the step carried on, so it wasn't read as asking again.
    expect(resumed?.handover).not.toContain('data-request.md');
    expect(existsSync(requestFile())).toBe(false);
    expect(jobOf().dataRuns).toMatchObject([{ by: 'Nick Ward', kind: 'read', database: 'Techservices', ticketKey: null, masked: 1 }]);
    expect(JSON.stringify(jobOf())).not.toContain('jo.bloggs');
  });

  it('a step that writes a new request asks again, and a fix then comes after the read (checks 3 and 9)', async () => {
    const runner = await startRunner({ understand: [request(READ), request(FIX), { write: BRIEF_NO }] });
    await addJob(runner);
    await until('the read card', () => jobOf().waiting?.kind === 'data-request');
    runner.dispatch('job-1', { type: 'DataRan', result: 'Count\n2', by: 'Nick' });
    await until('the fix card', () => jobOf().waiting?.kind === 'data-request' && (jobOf().waiting as { request?: string }).request === 'fix');
    expect(jobOf().dataRuns).toHaveLength(1);
    expect(runsOf('understand')).toHaveLength(2);
    runner.dispatch('job-1', { type: 'DataRan', result: 'Count\n2', by: 'Nick' });
    await until('understand ran a third time', () => runsOf('understand').length === 3);
    expect(jobOf().dataRuns?.map((r) => r.kind)).toEqual(['read', 'fix']);
  });

  it('a fix with no read answered stops the step, saying a read card comes first; no card is raised', async () => {
    const runner = await startRunner({ understand: [request(FIX)] });
    await addJob(runner);
    await until('the step stopped', () => jobOf().stopped !== null);
    expect(jobOf().stopped?.reason).toContain('a read card');
    expect(jobOf().waiting).toBeNull();
    expect(existsSync(requestFile())).toBe(false);
  });

  it('a read that is not SELECT only stops the step with the reasons, and Resume tells the agent', async () => {
    const runner = await startRunner({ understand: [request('Database: D\nKind: read\nWhy: w\n```sql\nDELETE FROM dbo.Members\n```\n'), { write: BRIEF_NO }] });
    await addJob(runner);
    await until('the step stopped', () => jobOf().stopped !== null);
    expect(jobOf().stopped?.reason).toContain('DELETE is not allowed in a read card');
    expect(jobOf().waiting).toBeNull();
    runner.dispatch('job-1', { type: 'Resume' });
    await until('understand resumed', () => runsOf('understand').length === 2);
    expect(runsOf('understand')[1]?.prompt).toContain('DELETE is not allowed in a read card');
  });

  it('data-guards.json neverQuery refuses a read, naming the table; no file means no guards', async () => {
    guards('{ "neverQuery": ["dbo.Customers"] }');
    const runner = await startRunner({ understand: [request('Database: D\nKind: read\nWhy: w\n```sql\nSELECT TOP 1 Id FROM [dbo].[customers]\n```\n')] });
    await addJob(runner);
    await until('the step stopped', () => jobOf().stopped !== null);
    expect(jobOf().stopped?.reason).toContain('dbo.Customers is in data-guards.json neverQuery');
    expect(jobOf().waiting).toBeNull();
  });

  it('a data-guards.json that does not read stops the step saying so, and is never treated as no guards', async () => {
    guards('{ "neverQuery": ["dbo.Customers"], "password": "not-printed" }');
    const runner = await startRunner({ understand: [request(READ)] });
    await addJob(runner);
    await until('the step stopped', () => jobOf().stopped !== null);
    expect(jobOf().stopped?.reason).toContain('fix data-guards.json, then Resume');
    expect(jobOf().stopped?.reason).not.toContain('not-printed');
    expect(jobOf().waiting).toBeNull();
  });

  it('a paste holding a password keeps the card, with why, and records nothing', async () => {
    const runner = await startRunner({ understand: [request(READ)] });
    await addJob(runner);
    await until('the data card', () => jobOf().waiting?.kind === 'data-request');
    expect(runner.dispatch('job-1', { type: 'DataRan', result: 'Server=db;Database=x;User Id=sa;Password=hunter2;', by: 'Nick' })).toBeNull();
    expect(jobOf().waiting).toMatchObject({ kind: 'data-request', refused: expect.stringContaining('nothing was kept') });
    expect(jobOf().dataRuns ?? []).toEqual([]);
    expect(JSON.stringify(jobOf())).not.toContain('hunter2');
    expect(existsSync(requestFile())).toBe(true);
    expect(runsOf('understand')).toHaveLength(1);
  });

  it('a reviewer is not read for data requests: a review stays independent of live data', async () => {
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ write: { 'src/a.txt': 'a\n' } }], review: [{ write: { ...findings(0), '.work-loop/data-request.md': READ } }] });
    await addJob(runner);
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(jobOf().dataRuns ?? []).toEqual([]);
  });
});

describe('the risk tier: low or normal, from the files the branch really changes', () => {
  const steps = () => logged().filter((l) => l.decision === undefined).map((r) => [r.step, r.model, r.effort]);

  it('a docs-only build is low: its review runs on the low-risk row (Sonnet, medium), its findings still go to fix and a recheck, and Nick still opens the PR', async () => {
    const runner = await startRunner({
      understand: [{ write: BRIEF_NO }],
      build: [{ write: { 'README.md': 'hello\n', 'docs/a.md': 'a\n' } }],
      review: [{ write: findings(1) }],
      fix: [{ write: { 'docs/a.md': 'b\n' } }],
      recheck: [{ write: findings(0) }],
    });
    await addJob(runner);
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(steps()).toEqual([
      ['understand', 'sonnet', 'medium'],
      ['build', 'sonnet', 'high'],
      ['review', 'sonnet', 'medium'],
      ['fix', 'sonnet', 'high'],
      ['recheck', 'sonnet', 'medium'],
    ]);
    expect(jobOf().risk?.decided).toMatchObject({ tier: 'low', file: null, after: 'fix' });
    expect(jobOf().risk?.measures).toMatchObject({ findings: 1, fixRounds: 1 });
    // The tier opened nothing and merged nothing: the PR gate is Nick's, as for any job.
    expect(jobOf().prUrl).toBeNull();
    expect(jobOf().stage).toBe('pr');
  });

  it('a build that touches code is normal whatever the plan said, on the full review row, and the job names the file', async () => {
    const runner = await startRunner({
      understand: [{ write: BRIEF }],
      plan: [{ write: { '.work-loop/plan.md': '# Plan\n\nRisk: low, only the README changes\n' } }],
      build: [{ write: { 'README.md': 'hello\n', 'src/a.txt': 'code\n' } }],
      review: [{ write: findings(0) }],
    });
    await addJob(runner);
    await until('the plan card', () => jobOf().waiting?.kind === 'approve-plan');
    expect(jobOf().risk?.proposed).toEqual({ tier: 'low', why: 'only the README changes' });
    expect(jobOf().risk?.decided ?? null).toBeNull();
    runner.dispatch('job-1', { type: 'PlanApproved' });
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(jobOf().risk?.decided).toMatchObject({ tier: 'normal', file: 'src/a.txt' });
    expect(runsOf('review')[0]).toMatchObject({ model: 'opus', effort: 'high' });
  });

  it("a repo's own lowRisk list replaces the default", async () => {
    repoSettings({ lowRisk: ['notes/'] });
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ write: { 'README.md': 'hello\n' } }], review: [{ write: findings(0) }] });
    await addJob(runner);
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    // README.md is on the default list, but this repo's list is only notes/.
    expect(jobOf().risk?.decided).toMatchObject({ tier: 'normal', file: 'README.md' });
    expect(runsOf('review')[0]).toMatchObject({ model: 'opus', effort: 'high' });
  });

  it('the files are read from git, not from the agent: a changed file the agent never mentioned counts', async () => {
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ write: { 'docs/a.md': 'a\n', 'package.json': '{}\n', '.work-loop/summary.md': '# Only the docs\n' } }], review: [{ write: findings(0) }] });
    await addJob(runner);
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(jobOf().risk?.decided).toMatchObject({ tier: 'normal', file: 'package.json' });
  });

  it('a lowRisk list that does not read stops the build, saying so: fix it, then Resume', async () => {
    repoSettings({ lowRisk: 'docs/' });
    const runner = await startRunner({ understand: [{ write: BRIEF_NO }], build: [{ write: { 'README.md': 'x\n' } }] });
    await addJob(runner);
    await until('the stop', () => jobOf().stopped !== null);
    expect(jobOf().stopped?.reason).toContain('lowRisk in repos.json');
    expect(jobOf().stopped?.reason).toContain('Fix it, then Resume');
  });
});

describe('a lean job (D58)', () => {
  const LEAN_REQUEST ='Add a greeting\n\nDone when: greet.txt says hello.';

  it('runs no understand, plan or recheck: the app writes the brief, build runs, a Sonnet review, fix, then the PR gate', async () => {
    const runner = await startRunner({
      build: [{ write: { 'greet.txt': 'hello' } }],
      review: [{ write: findings(1) }],
      fix: [{ write: { 'greet.txt': 'hello, world' } }],
    });
    await runner.add({ id: 'job-1', request: LEAN_REQUEST, kind: 'build', repoPath: repo, lean: true });

    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(jobOf().stage).toBe('pr');
    expect(logged().filter((l) => l.decision === undefined).map((r) => [r.step, r.model, r.effort])).toEqual([
      ['build', 'sonnet', 'high'],
      ['review', 'sonnet', 'medium'],
      ['fix', 'sonnet', 'high'],
    ]);
    expect(runsOf('understand')).toEqual([]);
    expect(runsOf('plan')).toEqual([]);
    expect(runsOf('recheck')).toEqual([]);

    // The app wrote what understand would have: the build and the reviewer read these.
    const folder = join(workspaceOf()?.worktree ?? '', '.work-loop');
    expect(readFileSync(join(folder, 'brief.md'), 'utf8')).toContain('Title: Add a greeting');
    expect(readFileSync(join(folder, 'brief.md'), 'utf8')).toContain('Outcome: change');
    expect(readFileSync(join(folder, 'done-when.md'), 'utf8')).toContain('greet.txt says hello.');
    expect(runsOf('review')[0]?.handover).toEqual(['done-when.md']);
    expect(jobOf().title).toBe('Add a greeting');
    expect(jobOf().lean).toBe(true);
    // Nothing a Claude run recorded for the steps it skipped.
    expect((stores[0] as Store).runsFor('job-1').map((r) => r.step)).toEqual(['build', 'review', 'fix']);
  });

  it('a job that is not lean still runs understand first, as before', async () => {
    const runner = await startRunner({
      understand: [{ write: BRIEF_NO }],
      build: [{ write: { 'greet.txt': 'hello' } }],
      review: [{ write: findings(0) }],
    });
    await runner.add({ id: 'job-1', request: LEAN_REQUEST, kind: 'build', repoPath: repo });
    await until('the PR gate', () => jobOf().waiting?.kind === 'open-pr');
    expect(runsOf('understand')).toHaveLength(1);
    expect(runsOf('review')[0]).toMatchObject({ model: 'opus', effort: 'high' });
  });
});

describe('a finding that asks Nick questions waits on him, one at a time, then the job is answered and approved', () => {
  const QUESTIONS =
    'Summary: The plan is written\n\n## Found\nThe design.\n\n## Questions for Nick\n\n' +
    '1. Should the primary repo name the branch?\n   Recommended: Yes, it keeps one branch name per job.\n' +
    '2. Is three repos the limit?\n   Recommended: Yes.\n';
  // The heading an older finding used: not the marked section, so it ends as an ordinary answer (D41's case).
  const OLD_STYLE = 'Summary: The plan is written\n\n## Found\nThe design.\n\n## Open questions\n\n1. Is three repos the limit?\n   Recommended: Yes.\n2. Should it merge in order?\n';
  const add = (r: Runner) => r.add({ id: 'job-1', request: 'Design it: Nick approves the plan', kind: 'build', repoPath: repo });

  it('stops as Waiting on you with the first question, not as ended; the last answer ends it approved; no cost beyond understand', async () => {
    const runner = await startRunner({ understand: [{ write: { '.work-loop/finding.md': QUESTIONS } }] });
    await add(runner);
    await until('the card', () => jobOf().waiting?.kind === 'finding-questions');
    expect(jobOf().outcome ?? null).toBeNull();
    expect(jobOf().stage).not.toBe('done');
    expect(waitsOnYou(jobOf())).toBe(true);
    const card = waitItems(jobOf())[0];
    expect(card).toMatchObject({ kind: 'finding-questions', position: 1, total: 2, question: 'Should the primary repo name the branch?' });
    expect(waitLabel(card as never)).toBe('Waiting on you: question 1 of 2');

    expect(runner.dispatch('job-1', { type: 'FindingQuestionAnswered', choice: 'take', by: 'Nick' })).toBeNull();
    expect(waitItems(jobOf())[0]).toMatchObject({ position: 2, question: 'Is three repos the limit?' });
    expect(jobOf().outcome ?? null).toBeNull();
    expect(runner.dispatch('job-1', { type: 'FindingQuestionAnswered', choice: 'answer', text: 'No: four', by: 'Nick' })).toBeNull();

    expect(jobOf().stage).toBe('done');
    expect(jobOf().outcome).toMatchObject({ kind: 'answer', summary: 'The plan is written' });
    expect(jobOf().outcome?.kind === 'answer' && jobOf().outcome).toHaveProperty('approvedAt');
    expect(waitsOnYou(jobOf())).toBe(false);
    expect((jobOf().questions ?? []).map((q) => [q.answer?.text, q.answer?.taken, q.answer?.by])).toEqual([
      ['Yes, it keeps one branch name per job.', true, 'Nick'],
      ['No: four', false, 'Nick'],
    ]);
    // Only understand ever ran: answering is the app's, not a session's.
    expect((stores[0] as Store).runsFor('job-1').map((r) => r.step)).toEqual(['understand']);
  });

  it('a finding with no marked section ends as an ordinary answer, as before', async () => {
    const runner = await startRunner({ understand: [{ write: { '.work-loop/finding.md': OLD_STYLE } }] });
    await add(runner);
    await until('answered', () => jobOf().outcome?.kind === 'answer');
    expect(jobOf().waiting).toBeNull();
    expect(jobOf().questions ?? []).toEqual([]);
    expect(jobOf().outcome).not.toHaveProperty('approvedAt');
  });

  it('Ask me these raises the card from the stored finding, running no step and recording no run', async () => {
    const runner = await startRunner({ understand: [{ write: { '.work-loop/finding.md': OLD_STYLE } }] });
    await add(runner);
    await until('answered', () => jobOf().outcome?.kind === 'answer');
    const runsBefore = (stores[0] as Store).runsFor('job-1').length;

    expect(runner.askQuestions('job-1')).toBeNull();
    expect(jobOf().waiting).toMatchObject({ kind: 'finding-questions' });
    expect(waitItems(jobOf())[0]).toMatchObject({ position: 1, total: 2, recommended: 'Yes.' });
    expect(jobOf().running).toBe(false);
    expect(jobOf().step).toBeNull();
    expect((stores[0] as Store).runsFor('job-1')).toHaveLength(runsBefore);

    // Not now ends it as the ordinary answer again, keeping what was asked; asking again carries on from there.
    expect(runner.dispatch('job-1', { type: 'FindingQuestionAnswered', choice: 'take', by: 'Nick' })).toBeNull();
    expect(runner.dispatch('job-1', { type: 'FindingQuestionsLater' })).toBeNull();
    expect(jobOf().outcome).not.toHaveProperty('approvedAt');
    expect(runner.askQuestions('job-1')).toBeNull();
    expect(waitItems(jobOf())[0]).toMatchObject({ position: 2, total: 2, question: 'Should it merge in order?', recommended: null });
    expect((stores[0] as Store).runsFor('job-1')).toHaveLength(runsBefore);
  });

  it('Ask me these says why when the finding is gone and the job kept no questions', async () => {
    const runner = await startRunner({ understand: [{ write: { '.work-loop/finding.md': 'Summary: Nothing to ask\n\n## Found\nx\n' } }] });
    await add(runner);
    await until('answered', () => jobOf().outcome?.kind === 'answer');
    expect(runner.askQuestions('job-1')).toBe('its finding lists no questions for you');
    expect(jobOf().waiting).toBeNull();
    expect(runner.askQuestions('job-nope')).toBe('no job job-nope');
  });
});
