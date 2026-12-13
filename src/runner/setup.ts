// The Setup screen's work: whether each tool ARIADNE runs as the engineer is installed and signed in, the commands
// that install it or sign in to it (each in a Windows Terminal tab the engineer watches), and the loop that checks
// again at startup, daily, while a job is held on a tool, and while a tab is open.
//
// Never a secret: ARIADNE only asks each tool whether it is signed in, and as whom. It never runs a command that prints
// a token, never reads a tool's own credential files, and keeps nothing from a check but its state, words, account
// (id, name and login) and time. A row's words come from fields it parsed (a version, a plan's name, repo names, an
// account's name), never from a tool's raw output. The only thing kept past a restart is the account the engineer
// said Yes to, through the `accounts` port.

import { existsSync } from 'node:fs';
import { win32 } from 'node:path';
import { GIT_NEEDED, parseGitVersion, versionParts } from '../../scripts/setup-lib.mjs';
import type { Account, ConfirmedAccount } from '../core/account.js';
import { type SignInTool, type ToolName, TOOLS, isSignInTool } from '../core/signin.js';
import { type ClaudeCommand, childEnv } from './claude.js';
import type { Exec, ExecOptions, ExecResult } from './exec.js';

/**
 * - missing: the tool isn't installed (spawning it fails: ENOENT);
 * - old: installed, too old (git before 2.38);
 * - signed-out: installed, not signed in (claude: not on a claude.ai login);
 * - not-team: claude is signed in with claude.ai, but not on a Team seat;
 * - cant-read: signed in, but can't read what the job needs (twg: ND; gh: a GitHub repo in repos.json);
 * - ok: ticked.
 */
export type ToolState = 'missing' | 'old' | 'signed-out' | 'not-team' | 'cant-read' | 'ok';

export interface ToolCheck {
  tool: ToolName;
  state: ToolState;
  /**
   * A few words from what the check parsed, never a tool's raw output: the version (old, and git ok), what claude is
   * signed in with instead (signed-out), the plan (not-team), what it can't read (cant-read: `ND`, or
   * `<owner>/<name>, …`), or `no GitHub repos added yet` (gh ok).
   */
  detail: string | null;
  /**
   * Who the tool says is signed in (twg's `user get`, `gh api user`, claude's `auth status`): only the fields named in
   * `Account`. Null when not signed in, or when the tool didn't say (git, a probe of gh).
   */
  account: Account | null;
  at: string;
}

/** What a sign-in probe found: for the runner, after a failed step or Jira call. */
export type Probe = 'missing' | 'signed-out' | 'ok';

/** The states in which a tool reports itself signed in, whatever it can read. */
export function isSignedIn(state: ToolState | undefined): boolean {
  return state === 'ok' || state === 'not-team' || state === 'cant-read';
}

/** The project a twg sign-in must be able to read. */
export const JIRA_PROJECT = 'ND';

/** Every argument list a check runs, by tool (a repo's slug and path as placeholders). The no-token test reads this. */
export const CHECK_COMMANDS = {
  claudeStatus: ['auth', 'status'],
  gitVersion: ['--version'],
  ghVersion: ['--version'],
  ghStatus: ['auth', 'status', '--hostname', 'github.com'],
  // GitHub's GET /user: who gh is signed in as. Only login, id and name are read from it.
  ghUser: ['api', 'user'],
  ghRepo: (slug: string): string[] => ['repo', 'view', slug, '--json', 'name'],
  gitOrigin: (path: string): string[] => ['-C', path, 'remote', 'get-url', 'origin'],
  twgUser: ['user', 'get', '-o', 'json', '--output-summary', 'none'],
  twgReadNd: ['jira', 'workitem', 'query', '--jql', `project = ${JIRA_PROJECT}`, '--fields', 'summary', '--limit', '1', '-o', 'json', '--output-summary', 'none'],
} as const;

/** Where Windows keeps the machine's and the user's Path. Read with `reg query <key> /v Path`. */
export const MACHINE_ENV_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';
export const USER_ENV_KEY = 'HKCU\\Environment';

/** Every command this module runs, as a file and its arguments: checks, the fresh PATH, and finding a tool. */
export const SETUP_COMMANDS: { file: string; args: readonly string[] }[] = [
  { file: 'claude', args: CHECK_COMMANDS.claudeStatus },
  { file: 'git', args: CHECK_COMMANDS.gitVersion },
  { file: 'gh', args: CHECK_COMMANDS.ghVersion },
  { file: 'gh', args: CHECK_COMMANDS.ghStatus },
  { file: 'gh', args: CHECK_COMMANDS.ghUser },
  { file: 'gh', args: CHECK_COMMANDS.ghRepo('<owner>/<name>') },
  { file: 'git', args: CHECK_COMMANDS.gitOrigin('<repo path>') },
  { file: 'twg', args: CHECK_COMMANDS.twgUser },
  { file: 'twg', args: CHECK_COMMANDS.twgReadNd },
  { file: 'reg', args: ['query', MACHINE_ENV_KEY, '/v', 'Path'] },
  { file: 'reg', args: ['query', USER_ENV_KEY, '/v', 'Path'] },
  { file: 'where.exe', args: ['<tool>.exe'] },
];

/** The winget package for each tool that has one. twg has none: Atlassian's own installer is its documented install. */
export const WINGET_IDS: Record<Exclude<ToolName, 'twg'>, string> = {
  claude: 'Anthropic.ClaudeCode',
  git: 'Git.Git',
  gh: 'GitHub.cli',
};

/** twg's supported Windows install, as Atlassian's twg-setup documents it. */
export const TWG_INSTALL_URL = 'https://teamwork-graph.atlassian.com/cli/install.ps1';
/** Atlassian's two documented lines, the second only once the download succeeded. With Claude Code's plugin. */
export const TWG_INSTALL_SCRIPT = [
  `curl.exe -fsSL ${TWG_INSTALL_URL} -o "$env:TEMP\\twg-install.ps1"`,
  'if ($LASTEXITCODE -eq 0) { powershell -ExecutionPolicy Bypass -File "$env:TEMP\\twg-install.ps1" -Plugin claude-code }',
].join('\n');

/** PowerShell's -EncodedCommand form: the script as UTF-16LE, in base64. No `;` reaches wt, which would split on it. */
export function encodedCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** wt.exe's own options, then `new-tab` with the tab's title, then the command it runs (as `trustTabArgs`). */
function tab(title: string, command: string[]): string[] {
  return ['-w', '0', 'new-tab', '--title', title, ...command];
}

export function installTitle(tool: ToolName): string {
  return `Install ${tool}`;
}

export function signInTitle(tool: SignInTool): string {
  return `Sign in to ${tool}`;
}

/** The Install tab: winget for claude, git and gh; Atlassian's installer for twg, the tab kept open to read. */
export function installArgs(tool: ToolName): string[] {
  if (tool === 'twg') {
    return tab(installTitle(tool), ['powershell', '-NoProfile', '-NoExit', '-EncodedCommand', encodedCommand(TWG_INSTALL_SCRIPT)]);
  }
  return tab(installTitle(tool), ['winget', 'install', '--id', WINGET_IDS[tool], '-e', '--source', 'winget']);
}

/** Each tool's own interactive sign-in, after the tool's command (its full path when known). */
export const SIGN_IN_COMMANDS: Record<SignInTool, string[]> = {
  claude: ['auth', 'login'],
  gh: ['auth', 'login', '--web', '--hostname', 'github.com'],
  twg: ['login'],
};

/** The Sign in tab: the tool's own sign-in, which the engineer finishes in the browser. git has none. */
export function signInArgs(tool: SignInTool, command: { file: string; args: string[] }): string[] {
  return tab(signInTitle(tool), [command.file, ...command.args, ...SIGN_IN_COMMANDS[tool]]);
}

/** Each tool's own sign-out, after the tool's command: Switch account runs it, then the tool's sign-in. */
export const SIGN_OUT_COMMANDS: Record<SignInTool, string[]> = {
  claude: ['auth', 'logout'],
  gh: ['auth', 'logout', '--hostname', 'github.com'],
  twg: ['logout'],
};

export function switchTitle(tool: SignInTool): string {
  return `Switch ${tool} account`;
}

/** A PowerShell single-quoted word: nothing in it is expanded, and a `'` is doubled. */
function psWord(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

/**
 * The Switch account tab: the tool's own sign-out, then its sign-in once the sign-out has ended (whatever it ended
 * with: a tool already signed out still signs in). A tab runs one command, so both go in one PowerShell script.
 */
export function switchScript(tool: SignInTool, command: { file: string; args: string[] }): string {
  const line = (rest: string[]): string => `& ${[command.file, ...command.args, ...rest].map(psWord).join(' ')}`;
  return [line(SIGN_OUT_COMMANDS[tool]), line(SIGN_IN_COMMANDS[tool])].join('\n');
}

export function switchArgs(tool: SignInTool, command: { file: string; args: string[] }): string[] {
  return tab(switchTitle(tool), ['powershell', '-NoProfile', '-EncodedCommand', encodedCommand(switchScript(tool, command))]);
}

/** `owner/name` from a GitHub origin URL (https or ssh, with or without `.git`), or null for any other host. */
export function githubSlug(url: string): string | null {
  const m = /github\.com[/:]([^/\s:]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m?.[1] && m[2] ? `${m[1]}/${m[2]}` : null;
}

export interface CheckContext {
  exec: Exec;
  env: NodeJS.ProcessEnv;
  /** The claude the app runs, when it found one; else `claude` on PATH. */
  claude: ClaudeCommand | null;
  /** The known repos (repos.json): gh must read each GitHub one. */
  repos: { name: string; path: string }[];
  now: string;
}

/** Runs a command; a tool that can't be started at all (ENOENT, or any spawn error) is 'missing'. */
async function attempt(exec: Exec, file: string, args: readonly string[], opts: ExecOptions): Promise<ExecResult | 'missing'> {
  try {
    return await exec(file, [...args], opts);
  } catch {
    return 'missing';
  }
}

function jsonOf(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text) as unknown;
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function atLeast(a: [number, number, number], b: [number, number, number]): boolean {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
}

/**
 * One tool's row. `deep` false stops once the sign-in is known (the runner's probe): no reads of ND or the repos.
 * Nothing a tool prints is kept: each answer is read for its exit code or a few named fields, then dropped.
 */
export async function checkTool(tool: ToolName, ctx: CheckContext, deep = true): Promise<ToolCheck> {
  const row = (state: ToolState, detail: string | null = null, account: Account | null = null): ToolCheck => ({ tool, state, detail, account, at: ctx.now });
  const env = childEnv(ctx.env);
  const opts: ExecOptions = { env };
  switch (tool) {
    case 'claude': {
      const r = await attempt(ctx.exec, ctx.claude?.file ?? 'claude', [...(ctx.claude?.args ?? []), ...CHECK_COMMANDS.claudeStatus], opts);
      if (r === 'missing') return row('missing');
      const s = jsonOf(r.stdout);
      // Only these six fields are read: the sign-in, and who (claude reports an email and an organisation, no name).
      const loggedIn = s?.['loggedIn'];
      const method = typeof s?.['authMethod'] === 'string' ? s['authMethod'] : null;
      const plan = typeof s?.['subscriptionType'] === 'string' ? s['subscriptionType'] : null;
      if (s === null || loggedIn === false || method !== 'claude.ai') return row('signed-out', loggedIn === true && method ? method : null);
      const email = text(s['email']);
      const orgId = text(s['orgId']);
      const account = email === null ? null : { id: `${email}|${orgId ?? ''}`, name: email, login: text(s['orgName']) };
      if (plan !== 'team') return row('not-team', plan, account);
      return row('ok', null, account);
    }
    case 'git': {
      const r = await attempt(ctx.exec, 'git', CHECK_COMMANDS.gitVersion, opts);
      if (r === 'missing') return row('missing');
      const version = parseGitVersion(r.stdout);
      const parts = versionParts(version);
      const needed = versionParts(GIT_NEEDED);
      if (version === null || parts === null || needed === null || !atLeast(parts, needed)) return row('old', version ?? 'unknown');
      return row('ok', version);
    }
    case 'gh': {
      if ((await attempt(ctx.exec, 'gh', CHECK_COMMANDS.ghVersion, opts)) === 'missing') return row('missing');
      const status = await attempt(ctx.exec, 'gh', CHECK_COMMANDS.ghStatus, opts);
      // The exit code only: gh's own words are dropped unread.
      if (status === 'missing' || status.code !== 0) return row('signed-out');
      if (!deep) return row('ok');
      const account = await ghAccount(ctx.exec, opts);
      const slugs: string[] = [];
      for (const repo of ctx.repos) {
        const origin = await attempt(ctx.exec, 'git', CHECK_COMMANDS.gitOrigin(repo.path), opts);
        const slug = origin === 'missing' || origin.code !== 0 ? null : githubSlug(origin.stdout);
        if (slug !== null && !slugs.some((s) => s.toLowerCase() === slug.toLowerCase())) slugs.push(slug);
      }
      if (slugs.length === 0) return row('ok', 'no GitHub repos added yet', account);
      const unread: string[] = [];
      for (const slug of slugs) {
        const r = await attempt(ctx.exec, 'gh', CHECK_COMMANDS.ghRepo(slug), opts);
        if (r === 'missing' || r.code !== 0) unread.push(slug);
      }
      return unread.length > 0 ? row('cant-read', unread.join(', '), account) : row('ok', null, account);
    }
    case 'twg': {
      const me = await attempt(ctx.exec, 'twg', CHECK_COMMANDS.twgUser, opts);
      if (me === 'missing') return row('missing');
      const raw = me.code === 0 ? jsonOf(me.stdout)?.['data'] : undefined;
      const data = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
      // Only these three fields are read.
      const accountId = text(data['accountId']);
      if (accountId === null) return row('signed-out');
      const email = text(data['email']);
      const account: Account = { id: accountId, name: text(data['name']) ?? email ?? accountId, login: email };
      if (!deep) return row('ok', null, account);
      const nd = await attempt(ctx.exec, 'twg', CHECK_COMMANDS.twgReadNd, opts);
      const issues = nd === 'missing' || nd.code !== 0 ? null : (jsonOf(nd.stdout)?.['data'] as { issues?: unknown } | undefined)?.issues;
      return Array.isArray(issues) && issues.length > 0 ? row('ok', null, account) : row('cant-read', JIRA_PROJECT, account);
    }
  }
}

/** A non-empty string field, or null. */
function text(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

/** Who gh is signed in as, from `gh api user`: its login, id and name only. Null if gh doesn't say. */
async function ghAccount(exec: Exec, opts: ExecOptions): Promise<Account | null> {
  const r = await attempt(exec, 'gh', CHECK_COMMANDS.ghUser, opts);
  const u = r === 'missing' || r.code !== 0 ? null : jsonOf(r.stdout);
  const login = text(u?.['login']);
  const id = u?.['id'];
  if (login === null || (typeof id !== 'number' && typeof id !== 'string') || String(id) === '') return null;
  return { id: String(id), name: text(u?.['name']) ?? login, login };
}

/** Whether a tool is signed in, for the runner after a failure: the sign-in alone, nothing it can read. */
export async function probeSignIn(tool: SignInTool, ctx: CheckContext): Promise<Probe> {
  const c = await checkTool(tool, ctx, false);
  return c.state === 'missing' ? 'missing' : isSignedIn(c.state) ? 'ok' : 'signed-out';
}

/** A variable from an environment, its name in any case (Windows' `Path`). */
function lookup(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

/** The value `reg query <key> /v Path` printed, or '' when it printed none. */
function regPath(stdout: string): string {
  return /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im.exec(stdout)?.[1]?.trim() ?? '';
}

/** twg's own install folder, which Atlassian's twg-setup falls back to when twg isn't on PATH. */
export function twgFallbackDir(env: NodeJS.ProcessEnv): string | null {
  const local = lookup(env, 'LOCALAPPDATA');
  return local ? win32.join(local, 'Programs', 'twg', 'bin') : null;
}

/**
 * The Path Windows has now: the machine's, then the user's (each `%VAR%` filled in), then this process's own, with no
 * folder twice (case and a trailing slash ignored), then twg's install folder when twg.exe is there. winget and twg's
 * installer change the Path in the registry, which a running app's environment never sees.
 */
export async function freshPath(exec: Exec, env: NodeJS.ProcessEnv, exists: (path: string) => boolean): Promise<string> {
  const read = async (key: string): Promise<string> => {
    const r = await attempt(exec, 'reg', ['query', key, '/v', 'Path'], {});
    return r === 'missing' || r.code !== 0 ? '' : regPath(r.stdout);
  };
  const expand = (text: string): string => text.replace(/%([^%;]+)%/g, (whole, name: string) => lookup(env, name) ?? whole);
  const all = [expand(await read(MACHINE_ENV_KEY)), expand(await read(USER_ENV_KEY)), lookup(env, 'PATH') ?? ''].join(';');
  const seen = new Set<string>();
  const parts: string[] = [];
  const add = (dir: string): void => {
    const key = dir.toLowerCase().replace(/[\\/]+$/, '');
    if (dir === '' || seen.has(key)) return;
    seen.add(key);
    parts.push(dir);
  };
  for (const dir of all.split(';')) add(dir.trim());
  const twg = twgFallbackDir(env);
  if (twg !== null && exists(win32.join(twg, 'twg.exe'))) add(twg);
  return parts.join(';');
}

/**
 * An Install, Sign in or Switch account tab the app watches: waiting for the tool, done (the tab can close), or gave
 * up after 10 min.
 */
export interface Watch {
  action: 'install' | 'sign-in' | 'switch';
  tab: string;
  state: 'waiting' | 'done' | 'gave-up';
}

/**
 * One row of the Setup screen: the last check (null before the first), whether one is going, any watch, and the
 * account the engineer confirmed for the tool (null for none, and always for git).
 */
export interface SetupRow {
  tool: ToolName;
  check: ToolCheck | null;
  checking: boolean;
  watch: Watch | null;
  confirmed: ConfirmedAccount | null;
}

/** Where confirmed accounts are kept (the app's store): the id, name, login and time, never a token. */
export interface ConfirmedAccounts {
  list(): ConfirmedAccount[];
  confirm(account: ConfirmedAccount): void;
}

export interface SetupOptions {
  exec: Exec;
  /** The environment checks run in. Default: this process's. */
  env?: () => NodeJS.ProcessEnv;
  /** Puts the fresh Path into the app's own environment, so its later twg, gh and claude spawns find a new install. */
  setPath?: (path: string) => void;
  exists?: (path: string) => boolean;
  platform?: NodeJS.Platform;
  claude?: () => ClaudeCommand | null;
  repos?: () => { name: string; path: string }[];
  /** Opens a Windows Terminal tab with wt.exe's arguments. None in the dev host, which has no window. */
  openTab?: (args: string[]) => Promise<void>;
  notify?: (text: string) => void;
  /** A tool reports it is signed in: newly, or while a job is held on it. Jobs held on it carry on. */
  onSignedIn?: (tool: SignInTool) => void;
  /** The tools some job is held on (`Runner.heldOn`): each is checked every minute until it is signed in. */
  held?: () => SignInTool[];
  /** The accounts the engineer confirmed. None in the dev host: there, no row is confirmed and Yes says so. */
  accounts?: ConfirmedAccounts;
  onChange?: () => void;
  now?: () => string;
  /** While a tab is open, how often its row is checked, and for how long. Defaults: 5 s, 10 min. */
  watchEveryMs?: number;
  watchForMs?: number;
  /** How often a tool a job is held on is checked. Default: every minute. */
  heldEveryMs?: number;
  /** How often every row is checked again. Default: daily. */
  everyMs?: number;
}

const WATCH_EVERY_MS = 5_000;
export const WATCH_FOR_MS = 10 * 60_000;
const HELD_EVERY_MS = 60_000;
export const CHECK_EVERY_MS = 24 * 60 * 60_000;

export class Setup {
  private readonly checks = new Map<ToolName, ToolCheck>();
  private readonly going = new Map<ToolName, Promise<ToolCheck>>();
  /**
   * Each watched tab. A Switch account watch also keeps the account id the tool reported when it opened (`from`) and
   * whether a check since found the tool signed out (`sawOut`): it is done only on a new sign-in, never on a check
   * that ran before the sign-out.
   */
  private readonly watches = new Map<ToolName, { watch: Watch; timer: NodeJS.Timeout | null; until: number; from: string | null; sawOut: boolean }>();
  private timers: NodeJS.Timeout[] = [];
  private stopped = false;

  constructor(private readonly opts: SetupOptions) {}

  private env(): NodeJS.ProcessEnv {
    return this.opts.env?.() ?? process.env;
  }

  private now(): string {
    return this.opts.now?.() ?? new Date().toISOString();
  }

  private context(): CheckContext {
    return { exec: this.opts.exec, env: this.env(), claude: this.opts.claude?.() ?? null, repos: this.opts.repos?.() ?? [], now: this.now() };
  }

  /** Every row, in the screen's order. Memory only (state, words, account and time), and each confirmed account. */
  rows(): SetupRow[] {
    const confirmed = this.opts.accounts?.list() ?? [];
    return TOOLS.map((tool) => ({
      tool,
      check: this.checks.get(tool) ?? null,
      checking: this.going.has(tool),
      watch: this.watches.get(tool)?.watch ?? null,
      confirmed: confirmed.find((a) => a.tool === tool) ?? null,
    }));
  }

  /**
   * Yes to "Is this you?": records the account the last check saw for the tool (its id, name and login, and the
   * time). `id` is the account the engineer was shown: refused if the tool reports another one now. Returns why not.
   */
  confirm(tool: ToolName, id: string): string | null {
    if (!isSignInTool(tool)) return `${tool} has no account`;
    const account = this.checks.get(tool)?.account ?? null;
    if (account === null) return `${tool} isn't signed in: check again`;
    if (account.id !== id) return 'the account changed meanwhile: check again';
    if (!this.opts.accounts) return 'accounts are confirmed only in the app';
    this.opts.accounts.confirm({ tool, id: account.id, name: account.name, login: account.login, at: this.now() });
    this.opts.onChange?.();
    return null;
  }

  /** Checks at once, then every day, and every minute each tool a job is held on. */
  async start(): Promise<SetupRow[]> {
    const every = (ms: number, run: () => void): void => {
      const t = setInterval(run, ms);
      t.unref();
      this.timers.push(t);
    };
    every(this.opts.everyMs ?? CHECK_EVERY_MS, () => void this.check());
    every(this.opts.heldEveryMs ?? HELD_EVERY_MS, () => {
      for (const tool of new Set(this.opts.held?.() ?? [])) void this.check(tool);
    });
    return this.check();
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const w of this.watches.values()) if (w.timer !== null) clearInterval(w.timer);
  }

  /** Brings the app's Path up to date from the registry (Windows only), so a tool installed meanwhile is found. */
  private async refreshPath(): Promise<void> {
    if ((this.opts.platform ?? process.platform) !== 'win32' || !this.opts.setPath) return;
    const path = await freshPath(this.opts.exec, this.env(), this.opts.exists ?? existsSync).catch(() => null);
    if (path) this.opts.setPath(path);
  }

  /** Checks one tool, or every tool. A check already going for a tool is shared. */
  async check(tool?: ToolName): Promise<SetupRow[]> {
    await this.refreshPath();
    await Promise.all((tool === undefined ? TOOLS : [tool]).map((t) => this.checkOne(t)));
    return this.rows();
  }

  private checkOne(tool: ToolName): Promise<ToolCheck> {
    const already = this.going.get(tool);
    if (already) return already;
    const going = (async (): Promise<ToolCheck> => {
      const before = this.checks.get(tool)?.state;
      const c = await checkTool(tool, this.context()).catch((): ToolCheck => ({ tool, state: 'missing', detail: null, account: null, at: this.now() }));
      this.checks.set(tool, c);
      if (isSignInTool(tool) && isSignedIn(c.state) && (!isSignedIn(before) || (this.opts.held?.() ?? []).includes(tool))) {
        this.opts.onSignedIn?.(tool);
      }
      this.afterCheck(tool, c);
      return c;
    })().finally(() => {
      this.going.delete(tool);
      this.opts.onChange?.();
    });
    this.going.set(tool, going);
    this.opts.onChange?.();
    return going;
  }

  /** A sign-in probe for the runner: the sign-in alone, on the fresh Path. The row is checked again if it isn't signed in. */
  async probe(tool: SignInTool): Promise<Probe> {
    await this.refreshPath();
    const found = await probeSignIn(tool, this.context()).catch((): Probe => 'signed-out');
    if (found !== 'ok') void this.check(tool);
    return found;
  }

  /** Opens the tool's Install tab and watches its row until it is installed. Returns why not, or null. */
  async install(tool: ToolName): Promise<string | null> {
    return this.openAndWatch(tool, 'install', installTitle(tool), installArgs(tool));
  }

  /** Opens the tool's own sign-in in a tab and watches its row until it reports signed in. Returns why not, or null. */
  async signIn(tool: ToolName): Promise<string | null> {
    if (!isSignInTool(tool)) return `${tool} has no sign-in`;
    await this.refreshPath();
    return this.openAndWatch(tool, 'sign-in', signInTitle(tool), signInArgs(tool, await this.commandOf(tool)));
  }

  /**
   * Switch account: the tool's own sign-out and then its sign-in, in one tab, then watches the row until the tool
   * reports a new sign-in (another account, or signed in again after being seen signed out). Returns why not, or null.
   */
  async switchAccount(tool: ToolName): Promise<string | null> {
    if (!isSignInTool(tool)) return `${tool} has no account`;
    await this.refreshPath();
    const from = this.checks.get(tool)?.account?.id ?? null;
    return this.openAndWatch(tool, 'switch', switchTitle(tool), switchArgs(tool, await this.commandOf(tool)), from);
  }

  /** The command a tab runs the tool with: the app's own claude, or the tool's full path on the fresh Path. */
  private async commandOf(tool: SignInTool): Promise<{ file: string; args: string[] }> {
    const claude = tool === 'claude' ? (this.opts.claude?.() ?? null) : null;
    return claude ?? { file: await this.locate(tool), args: [] };
  }

  /**
   * The tool's full path on the fresh Path, or its bare name: a Terminal window opened before an install may still
   * have the old Path, so the tab is given the file itself.
   */
  private async locate(tool: SignInTool): Promise<string> {
    if ((this.opts.platform ?? process.platform) !== 'win32') return tool;
    const r = await attempt(this.opts.exec, 'where.exe', [`${tool}.exe`], { env: this.env() });
    const first = r === 'missing' || r.code !== 0 ? undefined : r.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== '');
    return first ?? tool;
  }

  private async openAndWatch(tool: ToolName, action: Watch['action'], title: string, args: string[], from: string | null = null): Promise<string | null> {
    if (!this.opts.openTab) return `${title} opens a Windows Terminal tab, so it runs only in the app: run it yourself, then check again`;
    try {
      await this.opts.openTab(args);
    } catch (err) {
      return `couldn't open the ${title} tab: ${err instanceof Error ? err.message : String(err)}`;
    }
    const old = this.watches.get(tool);
    if (old?.timer) clearInterval(old.timer);
    const timer = setInterval(() => void this.watchTick(tool), this.opts.watchEveryMs ?? WATCH_EVERY_MS);
    timer.unref();
    this.watches.set(tool, { watch: { action, tab: title, state: 'waiting' }, timer, until: Date.now() + (this.opts.watchForMs ?? WATCH_FOR_MS), from, sawOut: false });
    this.opts.onChange?.();
    return null;
  }

  private async watchTick(tool: ToolName): Promise<void> {
    const w = this.watches.get(tool);
    if (!w || w.watch.state !== 'waiting' || this.stopped) return;
    await this.check(tool);
    const still = this.watches.get(tool);
    if (still !== w || w.watch.state !== 'waiting') return;
    if (Date.now() >= w.until) {
      this.endWatch(tool, 'gave-up');
      this.opts.onChange?.();
    }
  }

  /** A watched row whose tool now reports what the tab was for: done, once, with the one notification. */
  private afterCheck(tool: ToolName, c: ToolCheck): void {
    const w = this.watches.get(tool);
    if (!w || w.watch.state !== 'waiting') return;
    if (!isSignedIn(c.state)) w.sawOut = true;
    const done =
      w.watch.action === 'install'
        ? c.state !== 'missing' && c.state !== 'old'
        : w.watch.action === 'sign-in'
          ? isSignedIn(c.state)
          : isSignedIn(c.state) && c.account !== null && (c.account.id !== w.from || w.sawOut);
    if (!done) return;
    this.endWatch(tool, 'done');
    this.opts.notify?.(`You can close the ${w.watch.tab} tab`);
  }

  private endWatch(tool: ToolName, state: 'done' | 'gave-up'): void {
    const w = this.watches.get(tool);
    if (!w) return;
    if (w.timer !== null) clearInterval(w.timer);
    this.watches.set(tool, { ...w, timer: null, watch: { ...w.watch, state } });
  }
}
