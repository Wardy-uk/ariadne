// MR7 through the real Runner: a three-repo job (saved with its extras by hand: nothing starts one through the app until MR10) opens
// one PR per repo, in the owner's order, each through its own host (GitHub with gh, Azure DevOps with az, on-premises TFS with its REST
// path and, when that is refused, its fallback draft), each recorded on its own repo. Real git (a bare origin per repo), the fake `claude`,
// and a fake gh, az and TFS: only their answers are faked, so what is pushed is checked in the real bare origins.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { boardOf } from '../../src/app/board.js';
import { type Job, createJob } from '../../src/core/job.js';
import { conflictOf } from '../../src/core/job.js';
import { repoConflictsOf } from '../../src/core/multirepo.js';
import { type Exec, type ExecResult } from '../../src/runner/exec.js';
import { exec as realExec } from '../../src/runner/exec.js';
import { Runner } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';
import { execFileSync } from '../helpers/proc.mjs';

vi.setConfig({ testTimeout: 120_000 });

const FAKE = resolve('test/runner/fake-claude.mjs');
const HOOK = resolve('hook/permission-request.mjs');
const SAFE_REMOVE = resolve('test/runner/fake-safe-remove.mjs');
const AT = '2026-12-23T09:00:00.000Z';
const REPOS = ['alpha', 'beta', 'gamma'] as const;
type RepoName = (typeof REPOS)[number];

/** Each repo's PR remote, on its own host. */
const REMOTE_URL: Record<RepoName, string> = {
  alpha: 'https://github.com/example/alpha.git',
  beta: 'https://dev.azure.com/example/proj/_git/beta',
  gamma: 'https://tfs.example.test/DefaultCollection/proj/_git/gamma',
};
const GH_PR = 'https://github.com/example/alpha/pull/11';
const AZ_PR = 'https://dev.azure.com/example/proj/_git/beta/pullrequest/42';

let root: string;
let paths: Record<RepoName, string>;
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

/** What the fake hosts do, changed by a test as it goes. */
interface Hosts {
  /** `az repos pr create` fails (the PR for beta can't be made). */
  azCreateFails: boolean;
  /** beta's PR conflicts, by Azure DevOps's own word. */
  azConflict: boolean;
  /** gh already lists alpha's PR as open from its branch. */
  ghHasPr: boolean;
  /** What TFS's REST API says to the PR POST. */
  tfsStatus: number;
}
let hosts: Hosts;
let calls: { file: string; args: string[]; cwd?: string }[];
/** The titles and bodies each host was given, by repo. */
let made: Record<string, { title: string; body: string }>;

const repoIn = (cwd: string | undefined): RepoName | null => REPOS.find((r) => cwd !== undefined && basename(cwd) === r) ?? null;

const fakeExec: Exec = async (file, args, opts) => {
  const cwd = opts?.cwd;
  const repo = repoIn(cwd);
  calls.push({ file, args, ...(cwd !== undefined ? { cwd } : {}) });
  const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
  const fail = (stderr: string): ExecResult => ({ code: 1, stdout: '', stderr });
  if (file === 'git' && args[0] === 'remote' && args[1] === 'get-url' && repo !== null) return ok(`${REMOTE_URL[repo]}\n`);
  if (file === 'git' && args[0] === 'credential') return ok('username=u\npassword=pw\n');
  if (file === 'gh') {
    if (args[0] === 'pr' && args[1] === 'create') {
      made.alpha = { title: args[args.indexOf('--title') + 1] ?? '', body: args[args.indexOf('--body') + 1] ?? '' };
      hosts.ghHasPr = true;
      return ok(`${GH_PR}\n`);
    }
    if (args[0] === 'pr' && args[1] === 'list') return ok(hosts.ghHasPr ? JSON.stringify([{ url: GH_PR }]) : '[]');
    if (args[0] === 'pr' && args[1] === 'view') return ok(JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }));
    return ok('[]');
  }
  // az is a .cmd on Windows, so it goes through cmd.exe.
  const az = file === 'az' ? args : file === 'cmd.exe' && args[2] === 'az' ? args.slice(3) : null;
  if (az !== null) {
    if (az[2] === 'create') {
      if (hosts.azCreateFails) return fail('az: the PR could not be created');
      const read = (flag: string): string => readFileSync((az[az.indexOf(flag) + 1] ?? '').slice(1), 'utf8');
      made.beta = { title: read('--title'), body: read('--description') };
      return ok(JSON.stringify({ pullRequestId: 42, repository: { webUrl: REMOTE_URL.beta } }));
    }
    if (az[2] === 'list') return ok('[]');
    if (az[2] === 'show') return ok(JSON.stringify({ mergeStatus: hosts.azConflict ? 'conflicts' : 'succeeded' }));
    return ok('[]');
  }
  // A push of a job branch by Bring up to date (its full ref) settles beta's conflict, as the host would see it.
  if (file === 'git' && args[0] === 'push' && repo === 'beta' && args.some((a) => a.startsWith('refs/heads/'))) hosts.azConflict = false;
  return realExec(file, args, opts);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-pr-multi-'));
  paths = { alpha: scratchRepo('alpha'), beta: scratchRepo('beta'), gamma: scratchRepo('gamma') };
  mkdirSync(join(root, 'data'), { recursive: true });
  mkdirSync(join(root, 'fake'));
  writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [paths.alpha]: { name: 'alpha' }, [paths.beta]: { name: 'beta' }, [paths.gamma]: { name: 'gamma' } }));
  hosts = { azCreateFails: false, azConflict: false, ghHasPr: false, tfsStatus: 403 };
  calls = [];
  made = {};
  runner = null;
  // On-premises TFS: its REST API refuses (the status the test chooses), so the PR falls back to TFS's create-PR page.
  vi.stubGlobal(
    'fetch',
    async (_url: string, init?: RequestInit) =>
      init?.method === 'OPTIONS'
        ? new Response('{"value":[{"resourceName":"pullRequests","releasedVersion":"6.0"}]}', { status: 200 })
        : new Response('{"message":"TF401027: you need the GitPullRequestContribute permission"}', { status: hosts.tfsStatus }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  runner?.stop();
  store?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const brief = (): string =>
  'Title: Change the contract\nSummary: three repos\nOutcome: change\nWhy: small\n\n' +
  '## Repos\n\n- alpha (primary): serves it\n- beta (extra, after: alpha): renders it\n- gamma (extra, after: beta): documents it\n\nVisible change: no\n';
const CONTRACT = '## Contract check\n- the plan field: alpha a.ts:1 (changes it); beta b.ts:3 (uses it): ok\n';
const findings = (body: string, open: number): string => `# Findings\n\n${body}\nTests: \`npm test\` 3 passed\nOpen findings: ${open}\n`;
const OPEN_BETA = `## 1. beta renders the wrong field (open)\nRepo: beta\nWhere: src/b.ts:3\nWhy: it fails\nTest: test/b.test.ts\n\n## Contract check\n- the plan field: alpha a.ts:1 (changes it); beta b.ts:3 (uses it): mismatch, finding 1\n`;
const BUILD = {
  write: { 'alpha/src/a.ts': 'a\n', 'beta/src/b.ts': 'b\n', 'gamma/src/g.ts': 'g\n', '.work-loop/summary.md': '# Change the contract\n\nBoth sides.\n' },
};
const GOOD = {
  understand: [{ write: { '.work-loop/brief.md': brief(), '.work-loop/done-when.md': '1. x\n' } }],
  plan: [{ write: { '.work-loop/plan.md': '# Plan\n' } }],
  build: [BUILD],
  review: [{ write: { '.work-loop/findings.md': findings(CONTRACT, 0) } }],
};

const jobOf = (): Job => store.getJob('job-m1') as Job;
const runsLog = (): { step: string; cwd: string; prompt: string }[] => {
  const file = join(root, 'fake', 'runs.log');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { step: string; cwd: string; prompt: string }) : [];
};
const creates = (): string[] => calls.filter((c) => (c.file === 'gh' && c.args[1] === 'create') || c.args.includes('create')).map((c) => `${c.file} ${c.args.join(' ')}`);
const pushedBranches = (): Record<RepoName, string> =>
  Object.fromEntries(REPOS.map((r) => [r, git(join(root, `${r}.git`), 'branch', '--list', 'work-loop/job-m1')])) as Record<RepoName, string>;

/** Saves a queued three-repo job and runs it, approving its plan, until `until` holds of it. */
async function run(script: object, until: (job: Job) => boolean): Promise<Job> {
  store = new Store(join(root, 'jobs.sqlite'));
  const single = createJob({ id: 'job-m1', request: 'Change the contract\n\nDone when: all three agree.', kind: 'build', repoPath: paths.alpha, baseBranch: 'main' }, AT);
  store.saveJob({
    ...single,
    extras: [
      { name: 'beta', repoPath: paths.beta, baseBranch: 'main', prRemote: 'origin', after: 'alpha' },
      { name: 'gamma', repoPath: paths.gamma, baseBranch: 'main', prRemote: 'origin', after: 'beta' },
    ],
  });
  runner = new Runner({
    store,
    dataDir: join(root, 'data'),
    claude: { file: process.execPath, args: [FAKE] },
    hookScript: HOOK,
    safeRemove: SAFE_REMOVE,
    exec: fakeExec,
    approvalTimeoutMs: 60_000,
    env: { ...process.env, FAKE_STATE: join(root, 'fake'), FAKE_SCRIPT: JSON.stringify(script) },
  });
  await runner.start();
  return waitFor(until);
}

async function waitFor(until: (job: Job) => boolean): Promise<Job> {
  const end = Date.now() + 90_000;
  for (;;) {
    const job = jobOf();
    if (job.waiting?.kind === 'approve-plan') (runner as Runner).dispatch('job-m1', { type: 'PlanApproved' });
    if (until(job)) return job;
    if (Date.now() > end) throw new Error(`timed out: ${JSON.stringify(job)} ${JSON.stringify(runsLog().map((r) => r.step))}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const allOpened = (j: Job): boolean => j.prUrl !== null && (j.extras ?? []).every((x) => x.pr?.url != null) && j.step === null && j.stage === 'pr';

describe('one PR per repo, opened in the owner order through each repo own host', () => {
  it('opens three PRs, one a TFS repo with its fallback draft when the API refuses, each recorded on its own repo', async () => {
    await run(GOOD, (j) => j.waiting?.kind === 'open-pr');
    expect(creates()).toEqual([]); // the gate asks first: nothing is opened yet
    expect((runner as Runner).dispatch('job-m1', { type: 'OpenPrApproved' })).toBeNull();
    const job = await waitFor(allOpened);

    // Each on its own repo: the primary's are the job's own fields, an extra's its own slot.
    expect(job.prUrl).toBe(GH_PR);
    const [beta, gamma] = job.extras ?? [];
    expect(beta?.pr?.url).toBe(AZ_PR);
    // TFS refused (403): the link is its create-PR page for gamma's branch, with why, and the draft is gamma's own.
    expect(gamma?.pr?.url).toBe(`${REMOTE_URL.gamma}/pullrequestcreate?sourceRef=work-loop%2Fjob-m1&targetRef=main`);
    expect(gamma?.pr?.prDraft?.why).toContain("the account can't create PRs on this repo (403)");
    expect(gamma?.pr?.prDraft?.title).toMatch(/\(3 of 3: gamma\)$/);
    expect(job.prDraft ?? null).toBeNull();
    expect(beta?.pr?.prDraft ?? null).toBeNull();
    for (const x of job.extras ?? []) expect(x.pr?.openedAt).toBeTruthy();
    expect(job.prOpenedAt).toBeTruthy();

    // Titles end "(n of m: <repo>)" and each body states the order and names the siblings in words, with no link to them.
    expect(made.alpha?.title).toBe('Change the contract (1 of 3: alpha)');
    expect(made.beta?.title).toBe('Change the contract (2 of 3: beta)');
    expect(made.alpha?.body).toContain('This is PR 1 of 3 for one piece of work across 3 repos. They merge in this order: alpha, then beta, then gamma.');
    expect(made.alpha?.body).toContain('beta and gamma merge after it.');
    expect(made.beta?.body).toContain('alpha must merge before this one.');
    expect(made.beta?.body).toContain('gamma merges after it.');
    for (const r of ['alpha', 'beta'] as const) expect(made[r]?.body).not.toMatch(/https?:\/\//);
    expect(gamma?.pr?.prDraft?.body).toContain('alpha and beta must merge before this one.');

    // In order, each through its own host: gh for alpha, az for beta, git's credential then TFS's REST for gamma, never gh or az for it.
    const order = calls.filter((c) => (c.file === 'gh' && c.args[1] === 'create') || c.args.includes('create') || c.args[0] === 'credential').map((c) => c.cwd && repoIn(c.cwd));
    expect(order).toEqual(['alpha', 'beta', 'gamma']);
    expect(calls.filter((c) => (c.file === 'gh' || c.file === 'cmd.exe' || c.file === 'az') && repoIn(c.cwd) === 'gamma')).toEqual([]);
    // Each branch was pushed to its own repo's origin, by the app.
    for (const r of REPOS) expect(pushedBranches()[r], r).toContain('work-loop/job-m1');
    // Each repo's branch is recorded as pushed, so clean-up never deletes it.
    expect(store.getWorkspaces('job-m1').map((w) => w.pushed)).toEqual([true, true, true]);
  });

  it('a PR for repo A is not opened while the review has open findings', async () => {
    const job = await run(
      {
        ...GOOD,
        review: [{ write: { '.work-loop/findings.md': findings(OPEN_BETA, 1) } }],
        fix: [{ write: { 'beta/src/b2.ts': 'b2\n' } }],
        recheck: [{ write: { '.work-loop/findings.md': findings(OPEN_BETA, 1) } }],
      },
      (j) => j.waiting?.kind === 'findings-remain',
    );
    expect(job.waiting).toMatchObject({ kind: 'findings-remain', openFindings: 1 });
    expect(runsLog().map((r) => r.step)).toEqual(['understand', 'plan', 'build', 'review', 'fix', 'recheck']);
    // Nothing was opened or pushed anywhere, for any repo: no PR call, no job branch on any origin, no PR link on any repo.
    expect(creates()).toEqual([]);
    expect(calls.some((c) => c.file === 'git' && c.args[0] === 'push')).toBe(false);
    expect(Object.values(pushedBranches())).toEqual(['', '', '']);
    expect(job.prUrl).toBeNull();
    expect((job.extras ?? []).map((x) => x.pr?.url ?? null)).toEqual([null, null]);
  });

  it('keeps the PR it made when a later repo fails, and opens only the missing ones when carried on', async () => {
    hosts.azCreateFails = true;
    await run(GOOD, (j) => j.waiting?.kind === 'open-pr');
    (runner as Runner).dispatch('job-m1', { type: 'OpenPrApproved' });
    const stopped = await waitFor((j) => j.stopped !== null);
    expect(stopped.stopped?.reason).toContain('az: the PR could not be created');
    // alpha's PR (first in order) was kept the moment it was made; beta's and gamma's were not.
    expect(stopped.prUrl).toBe(GH_PR);
    expect((stopped.extras ?? []).map((x) => x.pr?.url ?? null)).toEqual([null, null]);
    expect(creates().filter((c) => c.startsWith('gh'))).toHaveLength(1);

    // Resume looks at each repo (check-pr): alpha's PR is open, beta's branch is pushed with no PR, gamma's is not pushed.
    hosts.azCreateFails = false;
    expect((runner as Runner).dispatch('job-m1', { type: 'Resume' })).toBeNull();
    const found = await waitFor((j) => j.waiting?.kind === 'pr-found');
    expect(found.waiting).toMatchObject({
      kind: 'pr-found',
      prUrl: GH_PR,
      branchPushed: true,
      repos: [
        { repo: 'beta', prUrl: null, branchPushed: true },
        { repo: 'gamma', prUrl: null, branchPushed: false },
      ],
    });
    expect((runner as Runner).dispatch('job-m1', { type: 'PrFoundDecision', choice: 'carry-on' })).toBeNull();
    const job = await waitFor(allOpened);
    expect(job.prUrl).toBe(GH_PR);
    expect(job.extras?.[0]?.pr?.url).toBe(AZ_PR);
    expect(job.extras?.[1]?.pr?.url).toContain('/pullrequestcreate');
    // alpha's PR was never made a second time.
    expect(creates().filter((c) => c.startsWith('gh'))).toHaveLength(1);
    expect(pushedBranches().gamma).toContain('work-loop/job-m1');
  });
});

describe('a conflict in one repo', () => {
  it('shows on that repo only, and Bring up to date runs for it, in its own worktree, and pushes only its branch', async () => {
    const update = {
      write: { 'beta/src/b.ts': 'merged\n', '.work-loop/update.md': '# Brought up to date\n' },
      git: [['-C', 'beta', 'add', '-A'], ['-C', 'beta', 'commit', '-q', '--no-edit']],
    };
    await run({ ...GOOD, update: [update] }, (j) => j.waiting?.kind === 'open-pr');
    (runner as Runner).dispatch('job-m1', { type: 'OpenPrApproved' });
    await waitFor(allOpened);

    // beta's trunk moved on with its own src/b.ts, and Azure DevOps says beta's PR conflicts. alpha and gamma don't.
    mkdirSync(join(paths.beta, 'src'), { recursive: true });
    writeFileSync(join(paths.beta, 'src', 'b.ts'), 'the trunk own b\n');
    git(paths.beta, 'add', '-A');
    git(paths.beta, 'commit', '-q', '-m', 'trunk moves');
    git(paths.beta, 'push', '-q', 'origin', 'main');
    hosts.azConflict = true;
    const alphaPushed = git(join(root, 'alpha.git'), 'rev-parse', 'work-loop/job-m1');
    const gammaPushed = git(join(root, 'gamma.git'), 'rev-parse', 'work-loop/job-m1');

    await (runner as Runner).readJobPrMerges('job-m1', { force: true });
    const read = jobOf();
    expect(read.prMerge).toMatchObject({ state: 'mergeable', files: [] });
    expect(read.extras?.[0]?.pr?.merge).toMatchObject({ state: 'conflicts', files: ['src/b.ts'] });
    expect(read.extras?.[1]?.pr?.merge).toMatchObject({ state: 'mergeable' });
    expect(conflictOf(read)).toBeNull();
    expect(repoConflictsOf(read, 'alpha')).toEqual([{ repo: 'beta', extra: 'beta', trunk: 'main', files: ['src/b.ts'] }]);
    const card = boardOf([read], Date.parse(AT)).columns.flatMap((c) => c.cards).find((c) => c.id === 'job-m1');
    expect(card?.conflicts).toEqual(['beta: src/b.ts']);

    // Bring up to date for alpha, which doesn't conflict, is refused; for beta it runs.
    expect((runner as Runner).dispatch('job-m1', { type: 'BringUpToDate' })).toContain("doesn't conflict");
    expect((runner as Runner).dispatch('job-m1', { type: 'BringUpToDate', repo: 'gamma' })).toContain("doesn't conflict");
    expect((runner as Runner).dispatch('job-m1', { type: 'BringUpToDate', repo: 'beta' })).toBeNull();
    await waitFor((j) => j.step === null && j.stage === 'pr' && j.extras?.[0]?.pr?.merge?.state === 'mergeable');

    const updateRun = runsLog().find((r) => r.step === 'update');
    expect(updateRun?.cwd).toMatch(/job-m1$/);
    expect(updateRun?.prompt).toContain("only beta's PR conflicts");
    expect(updateRun?.prompt).toMatch(/beta's worktree, .*job-m1[\\/]beta/);
    // beta's branch has main merged in and is pushed; alpha's and gamma's branches on their origins are untouched.
    expect(git(join(root, 'beta.git'), 'merge-base', '--is-ancestor', git(join(root, 'beta.git'), 'rev-parse', 'main'), 'work-loop/job-m1')).toBe('');
    expect(git(join(root, 'alpha.git'), 'rev-parse', 'work-loop/job-m1')).toBe(alphaPushed);
    expect(git(join(root, 'gamma.git'), 'rev-parse', 'work-loop/job-m1')).toBe(gammaPushed);
    const done = jobOf();
    expect(done.updateRepo).toBeUndefined();
    expect(done.prMerge).toMatchObject({ state: 'mergeable' });
    expect(done.stopped).toBeNull();
  });
});

describe('the repo that restarts ARIADNE must merge last, refused at plan time', () => {
  const restartRecipe = { deployedSha: { command: 'git rev-parse HEAD' }, steps: [{ name: 'restart', type: 'restart-self' }] };
  const withRecipeOn = (repo: RepoName): void =>
    writeFileSync(
      join(root, 'data', 'repos.json'),
      JSON.stringify(Object.fromEntries(REPOS.map((r) => [paths[r], { name: r, ...(r === repo ? { deploy: restartRecipe } : {}) }]))),
    );

  it('stops the plan, naming the repo and the order, before any plan is offered or any build starts', async () => {
    withRecipeOn('alpha');
    const job = await run(GOOD, (j) => j.stopped !== null);
    expect(job.step).toBe('plan');
    expect(job.stopped?.reason).toContain("alpha's deploy restarts ARIADNE, so it must merge last, but the order is alpha, then beta, then gamma");
    expect(job.waiting).toBeNull();
    expect(runsLog().map((r) => r.step)).toEqual(['understand', 'plan']);
    expect(creates()).toEqual([]);
  });

  it('lets the restart repo go last', async () => {
    withRecipeOn('gamma');
    // The order passes the check: the plan is offered and approved, and the job runs on to the open-pr gate with nothing stopped.
    const job = await run(GOOD, (j) => j.waiting?.kind === 'open-pr');
    expect(job.stopped).toBeNull();
    expect(runsLog().map((r) => r.step)).toEqual(['understand', 'plan', 'build', 'review']);
  });
});
