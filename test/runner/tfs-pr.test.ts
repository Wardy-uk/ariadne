// Making the PR on an on-premises TFS through its Git REST API, end to end: a scratch bare repo reached through
// `insteadOf` (the remote's URL is a TFS one on 127.0.0.1), a fake TFS server on node's `http`, and a fake git
// credential helper (a node script counting what git asks of it). The login comes from `git credential fill` for that
// one call only; when the call can't be made, the card falls back to TFS's create-PR page with the reason.

import { execFileSync } from '../helpers/proc.mjs';
import { type Dirent, appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mergeViewOf, prLinkLabel } from '../../src/app/board.js';
import { type Job, createJob } from '../../src/core/job.js';
import { type Exec, exec as realExec } from '../../src/runner/exec.js';
import { prText } from '../../src/runner/pr.js';
import { Runner } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';

// Each step spawns node and git several times: slow on Windows.
vi.setConfig({ testTimeout: 60_000 });

const HOOK = resolve('hook/permission-request.mjs');
const FAKE = resolve('test/runner/fake-claude.mjs');
const SAFE_REMOVE = resolve('test/runner/fake-safe-remove.mjs');
const BRANCH = 'work-loop/job-1';
const TOKEN = 'tok-SECRET-9f3a7c1e';
const BASIC = Buffer.from(`ci:${TOKEN}`).toString('base64');

interface Seen {
  method: string;
  url: string;
  authorization: string | undefined;
  body: string;
}
interface Fake {
  /** The reply to OPTIONS on the git area. */
  options: { status: number; body: string };
  /** The reply to the POST: a status and body, or 'drop' to end the connection. */
  post: { status: number; body: string } | 'drop';
}
const RESOURCES = (released: string, max: string): string =>
  JSON.stringify({ count: 2, value: [{ resourceName: 'repositories', releasedVersion: '7.1', maxVersion: '7.1' }, { resourceName: 'pullRequests', releasedVersion: released, maxVersion: max }] });

let root: string;
let repo: string;
let worktree: string;
let trunkCommit: string;
let server: Server;
let url: string;
let seen: Seen[];
let fake: Fake;
let stores: Store[];
let runners: Runner[];
let calls: { file: string; args: string[]; input?: string }[];
let notes: string[];

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd }).toString().trim();
const bare = (name: string): string => join(root, `${name}.git`).replace(/\\/g, '/');
const branchOnTfs = (): boolean => git(root, 'ls-remote', '--heads', bare('tfs'), BRANCH) !== '';
const link = (): string => `${url}/pullrequestcreate?sourceRef=work-loop%2Fjob-1&targetRef=main`;
const helperLog = (): string => (existsSync(join(root, 'helper', 'calls.log')) ? readFileSync(join(root, 'helper', 'calls.log'), 'utf8') : '');

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-tfs-pr-'));
  repo = join(root, 'repo');
  worktree = join(root, 'data', 'work', 'jobs', 'job-1');
  mkdirSync(repo);
  mkdirSync(join(root, 'state'));
  mkdirSync(join(root, 'helper'));
  seen = [];
  fake = { options: { status: 200, body: RESOURCES('7.1', '7.2') }, post: { status: 201, body: JSON.stringify({ pullRequestId: 42 }) } };
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (d: Buffer) => (body += d.toString()));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', authorization: req.headers.authorization, body });
      if (req.method === 'OPTIONS') {
        res.writeHead(fake.options.status, { 'Content-Type': 'application/json' }).end(fake.options.body);
      } else if (fake.post === 'drop') {
        req.socket.destroy();
      } else {
        res.writeHead(fake.post.status, { 'Content-Type': 'application/json' }).end(fake.post.body);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/Coll/Proj/_git/Repo`;

  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'Test');
  writeFileSync(join(repo, 'README.md'), 'scratch\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'start');
  trunkCommit = git(repo, 'rev-parse', 'HEAD');
  git(root, 'init', '-q', '--bare', '-b', 'main', bare('tfs'));
  git(repo, 'push', '-q', bare('tfs'), 'main');
  git(repo, 'remote', 'add', 'origin', url);
  git(repo, 'config', `url.${bare('tfs')}.insteadOf`, url);
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(join(root, 'data', 'repos.json'), JSON.stringify({ [repo]: { askOnStartup: false } }));
  stores = [];
  runners = [];
  calls = [];
  notes = [];
});

afterEach(async () => {
  for (const r of runners) r.stop();
  for (const s of stores) s.close();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** The repo's only credential helper: a node script that logs each call and answers `get` as `mode` says. */
function helper(mode: 'token' | 'none'): void {
  const script = join(root, 'helper', 'helper.cjs').replace(/\\/g, '/');
  writeFileSync(
    script,
    `const fs = require('fs');
const [, , log, mode, action] = process.argv;
let input = '';
process.stdin.on('data', (d) => (input += d)).on('end', () => {
  fs.appendFileSync(log, action + ' ' + input.replace(/\\r?\\n/g, '|') + '\\n');
  if (action === 'get' && mode === 'token') process.stdout.write('username=ci\\npassword=${TOKEN}\\n');
});
`,
  );
  const log = join(root, 'helper', 'calls.log').replace(/\\/g, '/');
  git(repo, 'config', '--replace-all', 'credential.helper', '');
  git(repo, 'config', '--add', 'credential.helper', `!"${process.execPath.replace(/\\/g, '/')}" "${script}" "${log}" ${mode}`);
}

const execWith =
  (gh?: (args: string[]) => string): Exec =>
  async (file, args, opts) => {
    calls.push({ file, args, ...(opts?.input !== undefined ? { input: opts.input } : {}) });
    if (file === 'gh' && gh) return { code: 0, stdout: gh(args), stderr: '' };
    if (file === 'gh' || args.includes('az')) return { code: 1, stdout: '', stderr: `not for TFS: ${file}` };
    return realExec(file, args, opts);
  };

async function startRunner(exec: Exec): Promise<Runner> {
  const store = new Store(join(root, 'jobs.sqlite'));
  stores.push(store);
  const runner = new Runner({
    store,
    dataDir: join(root, 'data'),
    claude: { file: process.execPath, args: [FAKE] },
    hookScript: HOOK,
    safeRemove: SAFE_REMOVE,
    approvalTimeoutMs: 60_000,
    exec,
    notify: (_id, text) => notes.push(text),
    env: { ...process.env, FAKE_STATE: join(root, 'state'), FAKE_SCRIPT: '{}' },
  });
  runners.push(runner);
  await runner.start();
  return runner;
}

const jobOf = (): Job => (stores[stores.length - 1] as Store).getJob('job-1') as Job;
const workspaceOf = () => (stores[stores.length - 1] as Store).getWorkspace('job-1');

async function until(what: string, ok: () => boolean, ms = 40_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}. Job: ${JSON.stringify(jobOf())}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** job-1 at the open-pr gate, with its own worktree and a branch of one commit. `doneWhen` is what the PR's body carries. */
function seed(doneWhen = 'greet.txt says hello.\n'): void {
  mkdirSync(join(root, 'data', 'work', 'jobs'), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, worktree, trunkCommit);
  appendFileSync(join(repo, '.git', 'info', 'exclude'), '\n/.work-loop/\n');
  mkdirSync(join(worktree, '.work-loop'));
  writeFileSync(join(worktree, '.work-loop', 'done-when.md'), doneWhen);
  writeFileSync(join(worktree, 'greet.txt'), 'hello\n');
  git(worktree, 'add', '-A');
  git(worktree, 'commit', '-q', '-m', 'greet');
  const s = new Store(join(root, 'jobs.sqlite'));
  const job = createJob({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: repo, baseBranch: 'main' }, '2026-12-16T09:00:00.000Z');
  s.saveJob({ ...job, stage: 'pr', waiting: { kind: 'open-pr' } });
  s.saveWorkspace({ jobId: 'job-1', worktree, branch: BRANCH, baseBranch: 'main', baseCommit: trunkCommit });
  s.close();
}

/** Seeds the job, approves open-pr and waits for its PR link. */
async function openPr(exec: Exec = execWith(), doneWhen?: string): Promise<Runner> {
  seed(doneWhen);
  const runner = await startRunner(exec);
  expect(runner.dispatch('job-1', { type: 'OpenPrApproved' })).toBeNull();
  await until('the PR link', () => jobOf().prUrl !== null || jobOf().stopped !== null);
  return runner;
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** Every place ARIADNE keeps anything for this job, as text: the data folder, the worktree, the store, the job, the notes, the exec calls. */
function everythingKept(): string[] {
  const files = [...filesUnder(join(root, 'data')), ...filesUnder(worktree), join(root, 'jobs.sqlite'), join(root, 'jobs.sqlite-wal'), join(repo, '.git', 'config')];
  const texts = files.filter((f) => existsSync(f)).map((f) => readFileSync(f).toString('latin1'));
  return [...texts, JSON.stringify(jobOf()), ...notes, JSON.stringify(calls.map((c) => [c.file, c.args, c.input ?? ''])), JSON.stringify(seen.map((s) => s.url + s.body))];
}
const holdsNoSecret = (): void => {
  for (const text of everythingKept()) {
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(BASIC);
  }
};

describe('making the PR on TFS through its REST API', () => {
  it('posts the drafted title and description with the job branch into the trunk, and the card shows the PR’s own link (checks 1 and 3)', async () => {
    helper('token');
    await openPr();
    const prUrl = `${url}/pullrequest/42`;
    expect(jobOf()).toMatchObject({ stage: 'pr', step: null, stopped: null, prUrl, prDraft: null });

    const posts = seen.filter((s) => s.method === 'POST');
    expect(posts).toHaveLength(1);
    const post = posts[0] as Seen;
    expect(post.url).toBe('/Coll/Proj/_apis/git/repositories/Repo/pullrequests?api-version=7.1');
    const sent = JSON.parse(post.body) as Record<string, unknown>;
    // Exactly the PR GitHub would get: the same title and body, no reviewers, no work items.
    const draft = prText(workspaceOf() as NonNullable<ReturnType<typeof workspaceOf>>, jobOf(), 0);
    expect(sent).toEqual({ sourceRefName: `refs/heads/${BRANCH}`, targetRefName: 'refs/heads/main', title: draft.title, description: draft.body });
    expect(draft.body).toContain('## Done when');
    expect(seen.every((s) => s.authorization === `Basic ${BASIC}`)).toBe(true);
    expect(seen.map((s) => s.method)).toEqual(['OPTIONS', 'POST']);
    expect(branchOnTfs()).toBe(true);

    // The card: "PR:" with the PR's link, Open the PR in TFS, and nothing to copy.
    expect(prLinkLabel(prUrl)).toBe('PR:');
    expect(mergeViewOf(jobOf())).toEqual({ kind: 'open-in', label: 'Open the PR in TFS', url: prUrl, tfs: true, draft: null });
    expect(notes.some((n) => n.includes(`PR opened: ${prUrl}`))).toBe(true);

    // The login: asked of git once, for this host, for this call; never approved or rejected; kept nowhere.
    const asked = helperLog().trim().split('\n');
    expect(asked).toHaveLength(1);
    expect(asked[0]).toBe(`get protocol=http|host=${new URL(url).host}|`);
    holdsNoSecret();
  });

  it('asks git for the login again at each open-pr, never keeping it between (check 3)', async () => {
    helper('token');
    const runner = await openPr();
    expect(helperLog().trim().split('\n')).toHaveLength(1);
    // The job is merged by hand off the PR, then the same open-pr is run again on a fresh job record.
    runner.stop();
    const s = new Store(join(root, 'jobs.sqlite'));
    s.saveJob({ ...(s.getJob('job-1') as Job), prUrl: null, prDraft: null, stage: 'pr', waiting: { kind: 'open-pr' } });
    s.close();
    const again = await startRunner(execWith());
    expect(again.dispatch('job-1', { type: 'OpenPrApproved' })).toBeNull();
    await until('the second link', () => helperLog().trim().split('\n').length === 2 && jobOf().prUrl !== null);
    expect(helperLog().trim().split('\n').every((l) => l.startsWith('get '))).toBe(true);
    holdsNoSecret();
  });

  for (const [what, options, version] of [
    ['its released version', RESOURCES('7.1', '7.2'), '7.1'],
    ['another released version', RESOURCES('6.0', '6.0'), '6.0'],
    ['the max version as a preview when none is released', RESOURCES('0.0', '5.1'), '5.1-preview'],
  ] as const) {
    it(`sends the api-version the server reports: ${what} (check 2)`, async () => {
      helper('token');
      fake.options = { status: 200, body: options };
      await openPr();
      expect(seen.find((s) => s.method === 'POST')?.url).toContain(`api-version=${version}`);
      expect(jobOf().prUrl).toBe(`${url}/pullrequest/42`);
    });
  }

  for (const [what, options] of [
    ['no pullRequests resource', JSON.stringify({ value: [{ resourceName: 'repositories', releasedVersion: '7.1', maxVersion: '7.1' }] })],
    ['no usable version', JSON.stringify({ value: [{ resourceName: 'pullRequests', releasedVersion: '0.0', maxVersion: '0.0' }] })],
    ['a reply that is not JSON', 'not json'],
  ] as const) {
    it(`falls back, and makes no guess, when the server's reply has ${what} (check 2)`, async () => {
      helper('token');
      fake.options = { status: 200, body: options };
      await openPr();
      expect(seen.map((s) => s.method)).toEqual(['OPTIONS']);
      expect(jobOf()).toMatchObject({ prUrl: link(), stopped: null });
      expect(jobOf().prDraft?.why).toContain("TFS didn't say which API version it takes");
    });
  }

  it('cuts a description over 4,000 characters, with a line saying so (check 4)', async () => {
    helper('token');
    await openPr(execWith(), `${'x'.repeat(5000)}\n`);
    const description = (JSON.parse((seen.find((s) => s.method === 'POST') as Seen).body) as { description: string }).description;
    expect(description.length).toBeLessThanOrEqual(4000);
    expect(description.endsWith('_Cut to 4,000 characters: the full description is in ARIADNE._')).toBe(true);
    expect(jobOf().prUrl).toBe(`${url}/pullrequest/42`);
  });

  it('sends a description that fits unchanged, with no such line (check 4)', async () => {
    helper('token');
    await openPr();
    const description = (JSON.parse((seen.find((s) => s.method === 'POST') as Seen).body) as { description: string }).description;
    expect(description).toBe(prText(workspaceOf() as NonNullable<ReturnType<typeof workspaceOf>>, jobOf(), 0).body);
    expect(description).not.toContain('_Cut to');
  });
});

describe('when the PR can’t be made on TFS (check 5)', () => {
  const cases: [string, () => void, RegExp, number][] = [
    ['git gives no login', () => helper('none'), /git has no saved login for 127\.0\.0\.1:\d+/, 0],
    ['the server refuses the login on the version read (401)', () => (fake.options = { status: 401, body: '' }), /TFS refused the login \(401\)/, 1],
    ['the server refuses the login on the PR (401)', () => (fake.post = { status: 401, body: '{}' }), /TFS refused the login \(401\)/, 2],
    ['the account can’t create PRs (403)', () => (fake.post = { status: 403, body: '{}' }), /can't create PRs on this repo \(403\)/, 2],
    [
      'the server answers 409 with a message',
      () => (fake.post = { status: 409, body: JSON.stringify({ message: 'TF401179: An active pull request for the source and target branch already exists.' }) }),
      /TFS refused the PR \(409\): TF401179: An active pull request for the source and target branch already exists\./,
      2,
    ],
    ['the server answers 500 with text', () => (fake.post = { status: 500, body: 'Server went away' }), /TFS refused the PR \(500\): Server went away/, 2],
    ['the reply has no pullRequestId', () => (fake.post = { status: 201, body: '{}' }), /TFS gave no PR id/, 2],
    ['the connection drops', () => (fake.post = 'drop'), /couldn't reach TFS/, 2],
  ];
  for (const [what, arrange, why, requests] of cases) {
    it(`${what}: the create-PR link and the draft with why, no stop, the branch still pushed`, async () => {
      helper('token');
      arrange();
      await openPr();
      expect(jobOf()).toMatchObject({ stage: 'pr', step: null, stopped: null, prUrl: link() });
      expect(jobOf().prDraft?.title).toBe('Add a greeting');
      const reason = jobOf().prDraft?.why ?? '';
      expect(reason).toMatch(why);
      expect(reason).not.toMatch(/[\r\n]/);
      expect(reason.length).toBeLessThanOrEqual(200);
      expect(seen).toHaveLength(requests);
      expect(branchOnTfs()).toBe(true);
      // The card falls back to today's: the create-PR link, with the draft to copy.
      expect(prLinkLabel(link())).toBe('Make the PR:');
      expect(mergeViewOf(jobOf())).toMatchObject({ kind: 'open-in', url: link(), draft: jobOf().prDraft });
      expect(notes.some((n) => n.includes(`branch pushed: make the PR at ${link()}`))).toBe(true);
      holdsNoSecret();
    });
  }

  it('a server message holding the token or its header is hidden, and a long one is cut to one line', async () => {
    helper('token');
    fake.post = { status: 400, body: JSON.stringify({ message: `Bad login ${TOKEN}\nBasic ${BASIC}\n${'y'.repeat(400)}` }) };
    await openPr();
    const reason = jobOf().prDraft?.why ?? '';
    expect(reason).toContain('TFS refused the PR (400): Bad login [hidden]');
    expect(reason).not.toMatch(/[\r\n]/);
    expect(reason.length).toBeLessThanOrEqual(200);
    holdsNoSecret();
  });

  it('the server being down gives the link and the reason, and the pushed branch stays (check 5)', async () => {
    helper('token');
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await openPr();
    expect(jobOf()).toMatchObject({ stopped: null, prUrl: link() });
    expect(jobOf().prDraft?.why).toMatch(/^couldn't reach TFS/);
    expect(branchOnTfs()).toBe(true);
    holdsNoSecret();
    // afterEach closes the server again: make that harmless.
    server = createServer();
  });
});

describe('other hosts (check 7)', () => {
  it('a GitHub remote opens its PR with gh as before: no credential asked of git, no request to any server', async () => {
    helper('token');
    const GH = 'https://github.com/example/repo.git';
    git(repo, 'remote', 'set-url', 'origin', GH);
    git(repo, 'config', '--add', `url.${bare('tfs')}.insteadOf`, GH);
    await openPr(execWith((args) => (args[1] === 'create' ? 'https://github.com/example/repo/pull/3\n' : '{}')));
    expect(jobOf()).toMatchObject({ prUrl: 'https://github.com/example/repo/pull/3', prDraft: null, stopped: null });
    expect(calls.find((c) => c.file === 'gh' && c.args[1] === 'create')?.args).toEqual(expect.arrayContaining(['--head', BRANCH, '--base', 'main']));
    expect(calls.some((c) => c.args[0] === 'credential')).toBe(false);
    expect(helperLog()).toBe('');
    expect(seen).toEqual([]);
    expect(mergeViewOf(jobOf())?.kind).toBe('merge');
  });
});
