// The Setup screen's checks, commands and loop, with a fake Exec and a fake tab: no real winget, wt, gh, twg or claude.

import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountWaits, rowViewOf } from '../../src/app/setup.js';
import type { ConfirmedAccount } from '../../src/core/account.js';
import type { Exec, ExecOptions } from '../../src/runner/exec.js';
import { Store } from '../../src/store/store.js';
import {
  CHECK_EVERY_MS,
  type CheckContext,
  SETUP_COMMANDS,
  SIGN_IN_COMMANDS,
  Setup,
  type SetupRow,
  switchArgs,
  TWG_INSTALL_URL,
  WATCH_FOR_MS,
  checkTool,
  freshPath,
  githubSlug,
  installArgs,
  probeSignIn,
  signInArgs,
} from '../../src/runner/setup.js';

const T = '2026-12-13T09:00:00.000Z';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

type Answer = { code?: number; stdout?: string; stderr?: string } | 'missing';

function enoent(file: string): Error {
  return Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' });
}

/**
 * A fake Exec answering by the command line (`<file> <args…>`): the longest key that the line starts with wins. A line
 * with no answer is a tool that isn't installed (ENOENT). Every line run is recorded.
 */
function fakeExec(answers: Record<string, Answer> | (() => Record<string, Answer>), calls: string[] = []): Exec {
  return async (file, args) => {
    const line = `${file} ${args.join(' ')}`;
    calls.push(line);
    const table = typeof answers === 'function' ? answers() : answers;
    const key = Object.keys(table)
      .filter((k) => line === k || line.startsWith(`${k} `))
      .sort((a, b) => b.length - a.length)[0];
    const a = key === undefined ? 'missing' : table[key];
    if (a === undefined || a === 'missing') throw enoent(file);
    return { code: a.code ?? 0, stdout: a.stdout ?? '', stderr: a.stderr ?? '' };
  };
}

const json = (v: unknown): string => JSON.stringify(v);

/** Every row of the store's accounts table, every column, read straight from the file. */
function rawAccounts(file: string): unknown[] {
  const db = new DatabaseSync(file);
  try {
    return db.prepare('SELECT * FROM accounts').all();
  } finally {
    db.close();
  }
}
const ctx = (exec: Exec, repos: CheckContext['repos'] = []): CheckContext => ({ exec, env: {}, claude: null, repos, now: T });

const CLAUDE = 'claude auth status';
const GH = { 'gh --version': { stdout: 'gh version 2.106.1' }, 'gh auth status --hostname github.com': { code: 0 } };
const TWG_USER = 'twg user get -o json --output-summary none';
const TWG_ND = 'twg jira workitem query --jql project = ND --fields summary --limit 1 -o json --output-summary none';
const TWG_OK = { [TWG_USER]: { stdout: json({ data: { accountId: 'acc-1', name: 'A Pilot', email: 'a@x.test' } }) }, [TWG_ND]: { stdout: json({ data: { issues: [{ key: 'ND-1' }] } }) } };
const GH_USER = 'gh api user';
const CLAUDE_TEAM = { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'team', email: 'a@x.test', orgId: 'org-1', orgName: 'Org' };

describe("each row's states (check 1)", () => {
  it('claude: missing, signed out, signed in with something else, not a Team seat, and signed in', async () => {
    const state = async (a: Answer) => (await checkTool('claude', ctx(fakeExec({ [CLAUDE]: a })))) as { state: string; detail: string | null };
    expect(await checkTool('claude', ctx(fakeExec({})))).toMatchObject({ state: 'missing' });
    expect(await state({ code: 1, stdout: json({ loggedIn: false, authMethod: 'none' }) })).toMatchObject({ state: 'signed-out', detail: null });
    expect(await state({ stdout: json({ loggedIn: true, authMethod: 'console' }) })).toMatchObject({ state: 'signed-out', detail: 'console' });
    expect(await state({ stdout: 'not json' })).toMatchObject({ state: 'signed-out' });
    expect(await state({ stdout: json({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro' }) })).toMatchObject({ state: 'not-team', detail: 'pro' });
    expect(await state({ stdout: json({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'team' }) })).toMatchObject({ state: 'ok' });
  });

  it("git: missing, too old for merge-tree, and new enough with no sign-in", async () => {
    expect(await checkTool('git', ctx(fakeExec({})))).toMatchObject({ state: 'missing' });
    expect(await checkTool('git', ctx(fakeExec({ 'git --version': { stdout: 'git version 2.30.1' } })))).toMatchObject({ state: 'old', detail: '2.30.1' });
    expect(await checkTool('git', ctx(fakeExec({ 'git --version': { stdout: 'git version 2.43.0.windows.1' } })))).toMatchObject({
      state: 'ok',
      detail: '2.43.0.windows.1',
    });
  });

  it('gh: missing, signed out by its exit code, and signed in with no GitHub repos yet', async () => {
    expect(await checkTool('gh', ctx(fakeExec({})))).toMatchObject({ state: 'missing' });
    expect(await checkTool('gh', ctx(fakeExec({ ...GH, 'gh auth status --hostname github.com': { code: 1 } })))).toMatchObject({ state: 'signed-out' });
    expect(await checkTool('gh', ctx(fakeExec(GH)))).toMatchObject({ state: 'ok', detail: 'no GitHub repos added yet' });
  });

  it("gh: signed in but can't read two GitHub repos names each; an Azure DevOps repo isn't checked", async () => {
    const calls: string[] = [];
    const exec = fakeExec(
      {
        ...GH,
        'git -C C:/r/one remote get-url origin': { stdout: 'https://github.com/example/one.git\n' },
        'git -C C:/r/two remote get-url origin': { stdout: 'git@github.com:other/two.git\n' },
        'git -C C:/r/three remote get-url origin': { stdout: 'https://github.com/example/three\n' },
        'git -C C:/r/ado remote get-url origin': { stdout: 'https://dev.azure.com/org/project/_git/ado\n' },
        'gh repo view example/one --json name': { code: 1 },
        'gh repo view other/two --json name': { code: 1 },
        'gh repo view example/three --json name': { code: 0 },
      },
      calls,
    );
    const repos = ['one', 'two', 'three', 'ado'].map((n) => ({ name: n, path: `C:/r/${n}` }));
    expect(await checkTool('gh', ctx(exec, repos))).toMatchObject({ state: 'cant-read', detail: 'example/one, other/two' });
    expect(calls.filter((c) => c.startsWith('gh repo view'))).toEqual([
      'gh repo view example/one --json name',
      'gh repo view other/two --json name',
      'gh repo view example/three --json name',
    ]);
    const readable = fakeExec({ ...GH, 'git -C C:/r/three remote get-url origin': { stdout: 'https://github.com/example/three\n' }, 'gh repo view example/three --json name': {} });
    expect(await checkTool('gh', ctx(readable, [{ name: 'three', path: 'C:/r/three' }]))).toMatchObject({ state: 'ok', detail: null });
  });

  it("twg: missing, signed out (an error, or no account), can't read ND (an error, or nothing found), and signed in", async () => {
    expect(await checkTool('twg', ctx(fakeExec({})))).toMatchObject({ state: 'missing' });
    expect(await checkTool('twg', ctx(fakeExec({ [TWG_USER]: { code: 1, stderr: 'not logged in' } })))).toMatchObject({ state: 'signed-out' });
    expect(await checkTool('twg', ctx(fakeExec({ [TWG_USER]: { stdout: json({ data: {} }) } })))).toMatchObject({ state: 'signed-out' });
    expect(await checkTool('twg', ctx(fakeExec({ ...TWG_OK, [TWG_ND]: { code: 1, stderr: 'no access' } })))).toMatchObject({ state: 'cant-read', detail: 'ND' });
    expect(await checkTool('twg', ctx(fakeExec({ ...TWG_OK, [TWG_ND]: { stdout: json({ data: { issues: [] } }) } })))).toMatchObject({
      state: 'cant-read',
      detail: 'ND',
    });
    expect(await checkTool('twg', ctx(fakeExec(TWG_OK)))).toMatchObject({ state: 'ok', detail: null });
  });

  it("the runner's probe asks only the sign-in: no ND read, no repos", async () => {
    const calls: string[] = [];
    expect(await probeSignIn('twg', ctx(fakeExec(TWG_OK, calls)))).toBe('ok');
    expect(calls).toEqual([TWG_USER]);
    expect(await probeSignIn('twg', ctx(fakeExec({ [TWG_USER]: { code: 1 } })))).toBe('signed-out');
    expect(await probeSignIn('gh', ctx(fakeExec({})))).toBe('missing');
    expect(await probeSignIn('claude', ctx(fakeExec({ [CLAUDE]: { stdout: json({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro' }) } })))).toBe('ok');
  });

  it('reads a GitHub slug from https and ssh origins, and nothing from another host', () => {
    expect(githubSlug('https://github.com/example/repo.git')).toBe('example/repo');
    expect(githubSlug('git@github.com:example/repo.git')).toBe('example/repo');
    expect(githubSlug('https://dev.azure.com/org/p/_git/repo')).toBeNull();
  });
});

describe('each row reads who the tool says is signed in (done-when 1 to 3)', () => {
  it("twg: data.accountId, data.name and data.email from user get", async () => {
    const c = await checkTool('twg', ctx(fakeExec(TWG_OK)));
    expect(c.account).toEqual({ id: 'acc-1', name: 'A Pilot', login: 'a@x.test' });
    expect(rowViewOf({ tool: 'twg', check: c, checking: false, watch: null, confirmed: null }).words).toBe('Signed in as A Pilot (a@x.test)');
    // The runner's probe reads it too, from the one call it makes.
    expect((await checkTool('twg', ctx(fakeExec(TWG_OK)), false)).account?.id).toBe('acc-1');
  });

  it('gh: login, id and name from gh api user; a null name shows the login alone; no answer is no account', async () => {
    const calls: string[] = [];
    const c = await checkTool('gh', ctx(fakeExec({ ...GH, [GH_USER]: { stdout: json({ login: 'apilot', id: 42, name: 'A Pilot' }) } }, calls)));
    expect(c).toMatchObject({ state: 'ok', account: { id: '42', name: 'A Pilot', login: 'apilot' } });
    expect(calls).toContain(GH_USER);
    expect(rowViewOf({ tool: 'gh', check: c, checking: false, watch: null, confirmed: null }).words).toBe('Signed in as A Pilot (apilot) · no GitHub repos added yet');
    const nameless = await checkTool('gh', ctx(fakeExec({ ...GH, [GH_USER]: { stdout: json({ login: 'apilot', id: 42, name: null }) } })));
    expect(nameless.account).toEqual({ id: '42', name: 'apilot', login: 'apilot' });
    expect(rowViewOf({ tool: 'gh', check: { ...nameless, detail: null }, checking: false, watch: null, confirmed: null }).words).toBe('Signed in as apilot');
    expect((await checkTool('gh', ctx(fakeExec({ ...GH, [GH_USER]: { code: 1 } })))).account).toBeNull();
    expect(SETUP_COMMANDS).toContainEqual({ file: 'gh', args: ['api', 'user'] });
  });

  it("claude: email, orgId and orgName from auth status (it reports no name and no account id)", async () => {
    const c = await checkTool('claude', ctx(fakeExec({ [CLAUDE]: { stdout: json(CLAUDE_TEAM) } })));
    expect(c).toMatchObject({ state: 'ok', account: { id: 'a@x.test|org-1', name: 'a@x.test', login: 'Org' } });
    expect(rowViewOf({ tool: 'claude', check: c, checking: false, watch: null, confirmed: null }).words).toBe('Signed in as a@x.test (Org)');
    // The same email in another organisation is another account.
    const other = await checkTool('claude', ctx(fakeExec({ [CLAUDE]: { stdout: json({ ...CLAUDE_TEAM, orgId: 'org-2' }) } })));
    expect(other.account?.id).not.toBe(c.account?.id);
    // Signed out: no account.
    expect((await checkTool('claude', ctx(fakeExec({ [CLAUDE]: { code: 1, stdout: json({ loggedIn: false }) } })))).account).toBeNull();
  });
});

describe('Yes records the account, and nothing else (done-when 5, 6, 8)', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'work-loop-accounts-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function withStore(store: Store, table: () => Record<string, Answer>) {
    const accounts = { list: () => store.confirmedAccounts(), confirm: (a: ConfirmedAccount) => store.confirmAccount(a) };
    return new Setup({ exec: fakeExec(table), platform: 'linux', accounts, now: () => T });
  }

  it('asks first, records the id, name and login with the time, and reads it back after the store is reopened', async () => {
    const file = join(dir, 'jobs.sqlite');
    let store = new Store(file);
    const setup = withStore(store, () => TWG_OK);
    await setup.check('twg');
    const twg = (): SetupRow => setup.rows().find((r) => r.tool === 'twg') ?? never();
    expect(rowViewOf(twg())).toMatchObject({ ticked: false, ask: 'first', askId: 'acc-1' });

    expect(setup.confirm('twg', 'acc-1')).toBeNull();
    expect(rowViewOf(twg())).toMatchObject({ ticked: true, ask: null });
    store.close();

    store = new Store(file);
    expect(store.confirmedAccounts()).toEqual([{ tool: 'twg', id: 'acc-1', name: 'A Pilot', login: 'a@x.test', at: T }]);
    const raw = rawAccounts(file);
    expect(raw).toEqual([{ tool: 'twg', account_id: 'acc-1', name: 'A Pilot', login: 'a@x.test', at: T }]);
    // A new run of the app: confirmed, so it asks nothing.
    const again = withStore(store, () => TWG_OK);
    await again.check('twg');
    expect(rowViewOf(again.rows().find((r) => r.tool === 'twg') ?? never()).ticked).toBe(true);
    store.close();
  });

  it('refuses Yes for an account other than the one the tool reports now, and for git', async () => {
    const store = new Store(join(dir, 'jobs.sqlite'));
    const setup = withStore(store, () => TWG_OK);
    expect(setup.confirm('twg', 'acc-1')).toBe("twg isn't signed in: check again");
    await setup.check('twg');
    expect(setup.confirm('twg', 'acc-2')).toBe('the account changed meanwhile: check again');
    expect(setup.confirm('git', 'x')).toBe('git has no account');
    expect(store.confirmedAccounts()).toEqual([]);
    expect(new Setup({ exec: fakeExec(TWG_OK), platform: 'linux' }).confirm('twg', 'acc-1')).toBe("twg isn't signed in: check again");
    store.close();
  });

  it('a later check finding another account asks again and raises the item; Yes on it records the new one', async () => {
    const store = new Store(join(dir, 'jobs.sqlite'));
    let who = { accountId: 'acc-1', name: 'A Pilot', email: 'a@x.test' };
    const setup = withStore(store, () => ({ ...TWG_OK, [TWG_USER]: { stdout: json({ data: who }) } }));
    await setup.check('twg');
    setup.confirm('twg', 'acc-1');
    await setup.check('twg');
    expect(accountWaits(setup.rows())).toEqual([]);

    who = { accountId: 'acc-2', name: 'B Other', email: 'b@x.test' };
    await setup.check('twg');
    expect(rowViewOf(setup.rows().find((r) => r.tool === 'twg') ?? never()).ask).toBe('changed');
    expect(accountWaits(setup.rows()).map((w) => w.line)).toEqual(['twg is now signed in as B Other, not A Pilot: is this right?']);

    expect(setup.confirm('twg', 'acc-2')).toBeNull();
    expect(accountWaits(setup.rows())).toEqual([]);
    expect(store.confirmedAccounts()).toEqual([{ tool: 'twg', id: 'acc-2', name: 'B Other', login: 'b@x.test', at: T }]);
    store.close();
  });

  it('a token-like field in any tool\'s output reaches neither the check, the row nor the stored account (done-when 4)', async () => {
    const secret = 'gho_FAKEFAKEFAKE0123456789';
    const file = join(dir, 'jobs.sqlite');
    const store = new Store(file);
    const setup = withStore(store, () => ({
      ...GH,
      [GH_USER]: { stdout: json({ login: 'apilot', id: 42, name: 'A Pilot', token: secret, oauthToken: secret }) },
      ...TWG_OK,
      [TWG_USER]: { stdout: json({ data: { accountId: 'acc-1', name: 'A Pilot', email: 'a@x.test', token: secret, accessToken: secret } }) },
      [CLAUDE]: { stdout: json({ ...CLAUDE_TEAM, oauthToken: secret, token: secret }) },
    }));
    const rows = await setup.check();
    for (const tool of ['claude', 'gh', 'twg'] as const) {
      const id = rows.find((r) => r.tool === tool)?.check?.account?.id ?? never();
      expect(setup.confirm(tool, id)).toBeNull();
    }
    const all = JSON.stringify([setup.rows(), setup.rows().map(rowViewOf), store.confirmedAccounts(), rawAccounts(file)]);
    expect(all).not.toContain(secret);
    expect(all).not.toMatch(/token/i);
    expect(store.confirmedAccounts()).toHaveLength(3);
    store.close();
  });
});

describe("Switch account opens the tool's own sign-out, then its sign-in (done-when 9)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const scriptOf = (args: string[]): string => Buffer.from(args[args.length - 1] ?? '', 'base64').toString('utf16le');

  it('one wt tab per tool, a PowerShell script with the sign-out and then the sign-in', () => {
    const twg = switchArgs('twg', { file: 'twg', args: [] });
    expect(twg.slice(0, 8)).toEqual(['-w', '0', 'new-tab', '--title', 'Switch twg account', 'powershell', '-NoProfile', '-EncodedCommand']);
    expect(twg).toHaveLength(9);
    expect(scriptOf(twg).split('\n')).toEqual(["& 'twg' 'logout'", "& 'twg' 'login'"]);
    expect(scriptOf(switchArgs('gh', { file: 'C:/Program Files/GitHub CLI/gh.exe', args: [] })).split('\n')).toEqual([
      "& 'C:/Program Files/GitHub CLI/gh.exe' 'auth' 'logout' '--hostname' 'github.com'",
      "& 'C:/Program Files/GitHub CLI/gh.exe' 'auth' 'login' '--web' '--hostname' 'github.com'",
    ]);
    expect(scriptOf(switchArgs('claude', { file: "C:/Users/o'neil/claude.exe", args: [] })).split('\n')).toEqual([
      "& 'C:/Users/o''neil/claude.exe' 'auth' 'logout'",
      "& 'C:/Users/o''neil/claude.exe' 'auth' 'login'",
    ]);
    // Nothing wt would split on reaches it, and no token command.
    for (const t of ['claude', 'gh', 'twg'] as const) {
      const args = switchArgs(t, { file: t, args: [] });
      expect(args.join(' ')).not.toContain(';');
      expect(scriptOf(args)).not.toMatch(/token|credential/i);
    }
  });

  it("opens the tab with the app's claude, and watches the row until the tool reports a new account", async () => {
    const tabs: string[][] = [];
    const notes: string[] = [];
    let status: object = CLAUDE_TEAM;
    const setup = new Setup({
      exec: fakeExec(() => ({ 'C:/bin/claude.exe auth status': { stdout: json(status) } })),
      platform: 'linux',
      claude: () => ({ file: 'C:/bin/claude.exe', args: [] }),
      openTab: async (a) => void tabs.push(a),
      notify: (n) => notes.push(n),
    });
    await setup.check('claude');
    expect(setup.rows()[0]?.check?.account?.id).toBe('a@x.test|org-1');
    expect(await setup.switchAccount('claude')).toBeNull();
    expect(tabs).toHaveLength(1);
    expect(scriptOf(tabs[0] ?? []).split('\n')).toEqual(["& 'C:/bin/claude.exe' 'auth' 'logout'", "& 'C:/bin/claude.exe' 'auth' 'login'"]);

    // A check before the sign-out has happened still sees the old account: not done.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(setup.rows()[0]?.watch).toMatchObject({ action: 'switch', state: 'waiting' });
    expect(rowViewOf(setup.rows()[0] ?? never()).words).toBe('Waiting for claude to report the new sign-in…');

    status = { ...CLAUDE_TEAM, email: 'b@x.test' };
    await vi.advanceTimersByTimeAsync(5_000);
    expect(setup.rows()[0]?.watch?.state).toBe('done');
    expect(notes).toEqual(['You can close the Switch claude account tab']);
    // Back to the question, for the new account.
    expect(rowViewOf(setup.rows()[0] ?? never())).toMatchObject({ ask: 'first', askId: 'b@x.test|org-1' });
    setup.stop();
  });

  it('is done when the same account signs in again after the tool was seen signed out', async () => {
    let out = false;
    const setup = new Setup({ exec: fakeExec(() => (out ? { [TWG_USER]: { code: 1 } } : TWG_OK)), platform: 'linux', openTab: async () => {} });
    await setup.check('twg');
    await setup.switchAccount('twg');
    out = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(setup.rows().find((r) => r.tool === 'twg')?.watch?.state).toBe('waiting');
    out = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(setup.rows().find((r) => r.tool === 'twg')?.watch?.state).toBe('done');
    setup.stop();
  });

  it('git has no account to switch', async () => {
    const tabs: string[][] = [];
    const setup = new Setup({ exec: fakeExec({}), platform: 'linux', openTab: async (a) => void tabs.push(a) });
    expect(await setup.switchAccount('git')).toBe('git has no account');
    expect(tabs).toEqual([]);
  });
});

describe('Install runs the right thing (check 2)', () => {
  it('winget with the package id for gh, git and claude, in a wt tab with wt options before new-tab', () => {
    expect(installArgs('gh')).toEqual(['-w', '0', 'new-tab', '--title', 'Install gh', 'winget', 'install', '--id', 'GitHub.cli', '-e', '--source', 'winget']);
    expect(installArgs('git')).toEqual(['-w', '0', 'new-tab', '--title', 'Install git', 'winget', 'install', '--id', 'Git.Git', '-e', '--source', 'winget']);
    expect(installArgs('claude')).toEqual([
      '-w',
      '0',
      'new-tab',
      '--title',
      'Install claude',
      'winget',
      'install',
      '--id',
      'Anthropic.ClaudeCode',
      '-e',
      '--source',
      'winget',
    ]);
  });

  it("twg: Atlassian's documented download of install.ps1, then powershell -ExecutionPolicy Bypass -File on it, kept open", () => {
    const args = installArgs('twg');
    expect(args.slice(0, 9)).toEqual(['-w', '0', 'new-tab', '--title', 'Install twg', 'powershell', '-NoProfile', '-NoExit', '-EncodedCommand']);
    expect(args).toHaveLength(10);
    const script = Buffer.from(args[9] ?? '', 'base64').toString('utf16le');
    expect(TWG_INSTALL_URL).toBe('https://teamwork-graph.atlassian.com/cli/install.ps1');
    const [download, install] = script.split('\n');
    expect(download).toBe('curl.exe -fsSL https://teamwork-graph.atlassian.com/cli/install.ps1 -o "$env:TEMP\\twg-install.ps1"');
    expect(install).toContain('powershell -ExecutionPolicy Bypass -File "$env:TEMP\\twg-install.ps1" -Plugin claude-code');
    // Nothing wt would split on reaches it.
    expect(args.join(' ')).not.toContain(';');
  });
});

describe("Sign in opens the tool's own sign-in (check 3)", () => {
  it('gh auth login --web, twg login and claude auth login, each in a wt tab', () => {
    expect(signInArgs('gh', { file: 'gh', args: [] })).toEqual(['-w', '0', 'new-tab', '--title', 'Sign in to gh', 'gh', 'auth', 'login', '--web', '--hostname', 'github.com']);
    expect(signInArgs('twg', { file: 'C:/tools/twg.exe', args: [] })).toEqual(['-w', '0', 'new-tab', '--title', 'Sign in to twg', 'C:/tools/twg.exe', 'login']);
    expect(signInArgs('claude', { file: 'C:/bin/claude.exe', args: [] })).toEqual(['-w', '0', 'new-tab', '--title', 'Sign in to claude', 'C:/bin/claude.exe', 'auth', 'login']);
  });

  it('git has no Sign in', async () => {
    expect(Object.keys(SIGN_IN_COMMANDS)).not.toContain('git');
    const tabs: string[][] = [];
    const setup = new Setup({ exec: fakeExec({}), platform: 'linux', openTab: async (a) => void tabs.push(a) });
    expect(await setup.signIn('git')).toBe('git has no sign-in');
    expect(tabs).toEqual([]);
  });
});

describe('the watch ticks the row (check 4)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function watched(table: () => Record<string, Answer>) {
    const tabs: string[][] = [];
    const notes: string[] = [];
    const signedIn: string[] = [];
    const setup = new Setup({
      exec: fakeExec(table),
      platform: 'linux',
      openTab: async (a) => void tabs.push(a),
      notify: (n) => notes.push(n),
      onSignedIn: (t) => signedIn.push(t),
    });
    const row = (tool: string) => setup.rows().find((r) => r.tool === tool);
    return { setup, tabs, notes, signedIn, row };
  }

  it('stays unticked while twg is signed out, then asks Is this you once it is, says the tab can close, and notifies once', async () => {
    let signedInNow = false;
    const w = watched(() => (signedInNow ? TWG_OK : { [TWG_USER]: { code: 1 } }));
    await w.setup.check('twg');
    expect(rowViewOf(w.row('twg') ?? never()).button).toBe('sign-in');

    expect(await w.setup.signIn('twg')).toBeNull();
    expect(w.tabs).toEqual([signInArgs('twg', { file: 'twg', args: [] })]);
    await vi.advanceTimersByTimeAsync(5_000);
    let view = rowViewOf(w.row('twg') ?? never());
    expect(view.ticked).toBe(false);
    expect(view.words).toBe("Waiting for twg to report it's signed in…");
    expect(view.button).toBeNull();

    signedInNow = true;
    await vi.advanceTimersByTimeAsync(5_000);
    view = rowViewOf(w.row('twg') ?? never());
    // A first sign-in: signed in, and not ticked until the engineer says it is them.
    expect(view).toMatchObject({ ticked: false, words: 'Signed in as A Pilot (a@x.test)', ask: 'first' });
    expect(view.note).toBe('You can close the Sign in to twg tab.');
    expect(w.notes).toEqual(['You can close the Sign in to twg tab']);
    expect(w.signedIn).toEqual(['twg']);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.notes).toHaveLength(1);
    expect(w.signedIn).toEqual(['twg']);
  });

  it('says what is still needed after 10 minutes with no change', async () => {
    const w = watched(() => ({ ...GH, 'gh auth status --hostname github.com': { code: 1 } }));
    await w.setup.check('gh');
    await w.setup.signIn('gh');
    await vi.advanceTimersByTimeAsync(WATCH_FOR_MS + 5_000);
    const view = rowViewOf(w.row('gh') ?? never());
    expect(w.row('gh')?.watch?.state).toBe('gave-up');
    expect(view.note).toBe("After 10 minutes gh hasn't reported it's signed in: installed, signed out.");
    expect(view.button).toBe('sign-in');
    expect(w.notes).toEqual([]);
  });

  it('Install moves the row on to its sign-in once the tool is found', async () => {
    let installed = false;
    const w = watched(() => (installed ? { ...GH, 'gh auth status --hostname github.com': { code: 1 } } : {}));
    await w.setup.check('gh');
    expect(rowViewOf(w.row('gh') ?? never()).button).toBe('install');
    expect(await w.setup.install('gh')).toBeNull();
    expect(w.tabs).toEqual([installArgs('gh')]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(rowViewOf(w.row('gh') ?? never()).words).toBe('Waiting for gh to install…');
    installed = true;
    await vi.advanceTimersByTimeAsync(5_000);
    const view = rowViewOf(w.row('gh') ?? never());
    expect(view.words).toBe('installed, signed out');
    expect(view.button).toBe('sign-in');
    expect(view.note).toBe('You can close the Install gh tab.');
    expect(w.notes).toEqual(['You can close the Install gh tab']);
  });

  it('a tab that fails to open says why, and nothing is watched', async () => {
    const setup = new Setup({ exec: fakeExec({}), platform: 'linux', openTab: async () => Promise.reject(new Error('wt.exe not found')) });
    expect(await setup.install('gh')).toBe("couldn't open the Install gh tab: wt.exe not found");
    expect(setup.rows().find((r) => r.tool === 'gh')?.watch).toBeNull();
  });

  it('the dev host, with no tabs, says to run it by hand', async () => {
    const setup = new Setup({ exec: fakeExec({}), platform: 'linux' });
    expect(await setup.install('twg')).toMatch(/runs only in the app/);
  });
});

describe('a tool installed while the app runs is found (check 5)', () => {
  const machine = '    Path    REG_EXPAND_SZ    %SystemRoot%\\system32;C:\\Program Files\\GitHub CLI\\';
  const user = '    Path    REG_EXPAND_SZ    %USERPROFILE%\\bin;C:\\Windows\\system32';
  const REG = {
    'reg query HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment /v Path': { stdout: `\r\nHKEY_LOCAL_MACHINE\\...\r\n${machine}\r\n` },
    'reg query HKCU\\Environment /v Path': { stdout: `\r\nHKEY_CURRENT_USER\\Environment\r\n${user}\r\n` },
  };
  const TWG_BIN = 'C:\\Users\\pilot\\AppData\\Local\\Programs\\twg\\bin';

  it("puts the registry's machine and user Path first, fills in %VAR%s, drops folders seen twice, and adds twg's folder when twg.exe is there", async () => {
    const env = { SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\pilot', Path: 'C:\\Windows\\System32;C:\\node\\', LOCALAPPDATA: 'C:\\Users\\pilot\\AppData\\Local' };
    const path = await freshPath(fakeExec(REG), env, (p) => p === `${TWG_BIN}\\twg.exe`);
    expect(path.split(';')).toEqual(['C:\\Windows\\system32', 'C:\\Program Files\\GitHub CLI\\', 'C:\\Users\\pilot\\bin', 'C:\\node\\', TWG_BIN]);
    const without = await freshPath(fakeExec(REG), env, () => false);
    expect(without.split(';')).not.toContain(TWG_BIN);
  });

  /** A tool spawned by name is found only when its folder is on the Path it is given. */
  function onPath(table: Record<string, Answer>, folders: Record<string, string>): Exec {
    const inner = fakeExec(table);
    return async (file, args, opts?: ExecOptions) => {
      const path = String(opts?.env?.['Path'] ?? opts?.env?.['PATH'] ?? '');
      const folder = folders[file];
      if (folder !== undefined && !path.split(';').includes(folder)) throw enoent(file);
      return inner(file, args, opts);
    };
  }

  it('gh only on the registry Path, and twg only in its own folder, read installed without a restart', async () => {
    const env: NodeJS.ProcessEnv = { SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\pilot', Path: 'C:\\Windows\\System32', LOCALAPPDATA: 'C:\\Users\\pilot\\AppData\\Local' };
    const exec = onPath({ ...REG, ...GH, ...TWG_OK }, { gh: 'C:\\Program Files\\GitHub CLI\\', twg: TWG_BIN });
    // The process's own Path has neither: checked with it, both are missing.
    expect(await checkTool('gh', { exec, env, claude: null, repos: [], now: T })).toMatchObject({ state: 'missing' });
    const setup = new Setup({
      exec,
      env: () => env,
      setPath: (p) => (env['Path'] = p),
      exists: (p) => p === `${TWG_BIN}\\twg.exe`,
      platform: 'win32',
    });
    const rows = await setup.check();
    expect(rows.find((r) => r.tool === 'gh')?.check?.state).toBe('ok');
    expect(rows.find((r) => r.tool === 'twg')?.check?.state).toBe('ok');
  });

  it("gives a Sign in tab the tool's full path on the fresh Path", async () => {
    const tabs: string[][] = [];
    const setup = new Setup({
      exec: fakeExec({ ...REG, 'where.exe gh.exe': { stdout: 'C:\\Program Files\\GitHub CLI\\gh.exe\r\n' } }),
      env: () => ({}),
      setPath: () => {},
      platform: 'win32',
      openTab: async (a) => void tabs.push(a),
    });
    await setup.signIn('gh');
    setup.stop();
    expect(tabs[0]?.[5]).toBe('C:\\Program Files\\GitHub CLI\\gh.exe');
  });
});

describe('nothing reads or stores a token (check 6)', () => {
  const lines = (): string[] => [
    ...SETUP_COMMANDS.map((c) => `${c.file} ${c.args.join(' ')}`),
    ...(['claude', 'git', 'gh', 'twg'] as const).map((t) => installArgs(t).join(' ')),
    ...(['claude', 'gh', 'twg'] as const).map((t) => signInArgs(t, { file: t, args: [] }).join(' ')),
    ...(['claude', 'gh', 'twg'] as const).map((t) => switchArgs(t, { file: t, args: [] }).join(' ')),
    ...(['claude', 'gh', 'twg'] as const).map((t) => Buffer.from(switchArgs(t, { file: t, args: [] })[8] ?? '', 'base64').toString('utf16le')),
    Buffer.from(installArgs('twg')[9] ?? '', 'base64').toString('utf16le'),
  ];

  it('runs only known commands, none of them a token command', () => {
    for (const line of lines()) {
      expect(line).not.toMatch(/token/i);
      expect(line).not.toMatch(/--show-token|auth token|credential/i);
    }
  });

  it('runs nothing outside its known list when it checks every row', async () => {
    const calls: string[] = [];
    const setup = new Setup({ exec: fakeExec({ ...GH, ...TWG_OK, 'git --version': { stdout: 'git version 2.47.0' } }, calls), platform: 'linux', repos: () => [{ name: 'r', path: 'C:/r' }] });
    await setup.check();
    const known = SETUP_COMMANDS.map((c) => `${c.file} ${c.args.join(' ')}`.replace(/<[^>]+>.*$/, ''));
    for (const call of calls) expect(known.some((k) => call.startsWith(k.trim())), call).toBe(true);
  });

  it("keeps nothing a tool printed: a token in gh's or twg's output never reaches a row", async () => {
    const secret = 'gho_FAKEFAKEFAKE0123456789';
    const exec = fakeExec({
      'gh --version': { stdout: 'gh version 2.106.1' },
      'gh auth status --hostname github.com': { code: 1, stderr: `Token: ${secret}\nThe token in default is invalid.` },
      [TWG_USER]: { stdout: json({ data: { accountId: 'acc-1', token: secret } }) },
      [TWG_ND]: { code: 1, stderr: `401 ${secret}` },
      [CLAUDE]: { stdout: json({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro', oauthToken: secret }) },
    });
    const setup = new Setup({ exec, platform: 'linux' });
    const rows = await setup.check();
    expect(JSON.stringify(rows)).not.toContain(secret);
    expect(JSON.stringify(rows.map(rowViewOf))).not.toContain(secret);
  });

  it("no source file names a tool's credential file or a token command", () => {
    const filesUnder = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]));
    const found = filesUnder(join(ROOT, 'src')).filter((f) => /hosts\.yml|\.credentials\.json|gh auth token|--show-token/i.test(readFileSync(f, 'utf8')));
    expect(found).toEqual([]);
  });

  it('keeps no store of its own: only the confirmed accounts, through the accounts port, which main.ts backs with the store', () => {
    const main = readFileSync(join(ROOT, 'src', 'app', 'main.ts'), 'utf8');
    const block = main.slice(main.indexOf('new Setup({'), main.indexOf('});', main.indexOf('new Setup({')));
    expect(block).not.toMatch(/store|dataDir:|writeFile/);
    const whole = main.slice(main.indexOf('new Setup({'), main.indexOf('onChange: () => setupChanged(),'));
    expect(whole).toContain('accounts: confirmedAccounts,');
    expect(whole.replace('accounts: confirmedAccounts,', '')).not.toMatch(/store|dataDir:|writeFile/);
    expect(main).toContain('const confirmedAccounts: ConfirmedAccounts = { list: () => store.confirmedAccounts(), confirm: (a) => store.confirmAccount(a) };');
    expect(readFileSync(join(ROOT, 'src', 'runner', 'setup.ts'), 'utf8')).not.toMatch(/writeFile|Store\b|appendFile/);
  });
});

describe('the loop (check 10)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('checks every row at startup and again 24 hours later, with nothing else needed', async () => {
    const calls: string[] = [];
    const setup = new Setup({ exec: fakeExec({ 'git --version': { stdout: 'git version 2.47.0' } }, calls), platform: 'linux' });
    await setup.start();
    const gitChecks = (): number => calls.filter((c) => c === 'git --version').length;
    expect(gitChecks()).toBe(1);
    expect(calls).toContain('claude auth status');
    expect(calls).toContain('gh --version');
    expect(calls).toContain(TWG_USER);
    await vi.advanceTimersByTimeAsync(CHECK_EVERY_MS - 60_000);
    expect(gitChecks()).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(gitChecks()).toBe(2);
    setup.stop();
  });

  it('checks a tool a job is held on every minute, and frees its jobs once it reports signed in', async () => {
    let signedInNow = false;
    const freed: string[] = [];
    const setup = new Setup({
      exec: fakeExec(() => (signedInNow ? TWG_OK : { [TWG_USER]: { code: 1 } })),
      platform: 'linux',
      held: () => ['twg'],
      onSignedIn: (t) => freed.push(t),
    });
    await setup.start();
    expect(freed).toEqual([]);
    signedInNow = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(freed).toEqual(['twg']);
    // Still held (the job hasn't moved yet): told again, which the runner takes as a no-op once nothing is held.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(freed).toEqual(['twg', 'twg']);
    setup.stop();
  });
});

function never(): never {
  throw new Error('no such row');
}
