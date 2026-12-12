// Per-repo settings, kept locally in <data>/repos.json, keyed by the repo's path:
//   { "C:/Users/NickW/Claude/nuero": { "trunk": "live", "setup": "npm ci",
//     "commands": { "test": "bash scripts/pidev/quick-test.sh <base>..HEAD", "testFile": "node backend/scripts/run-tests.js" } } }
// A job always starts from a fresh fetch of the trunk, never from what the local checkout has checked out.

import { existsSync, readFileSync, watch, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DeployMode, DeployStep, RepoKind } from '../core/job.js';
import { type Exec, run } from './exec.js';

export type { RepoKind };

export interface RepoConfig {
  /** What Nick calls the repo in the app's box, e.g. "neuro". Default: the folder's name. */
  name?: string;
  /** The branch jobs start from and PRs target. Default: the remote's HEAD branch. */
  trunk?: string;
  /**
   * A command line run in every new worktree before its first step, e.g. `npm ci`. The worktree is then removed
   * only through safe-remove.js, as setup may leave links in it.
   */
  setup?: string;
  /** The repo's own commands, run from the repo's root. Reviewers may run these and nothing else beyond reading. */
  commands?: RepoCommands;
  /**
   * Steps are refused, with no card, anything that merges, approves, abandons or auto-completes a PR, bypasses a branch
   * policy, or pushes to the trunk. Off, those raise a card like the rest of the never-trust list. Missing means on.
   */
  protectTrunk?: boolean;
  /** After a restart, a step that was running waits for Nick (Resume or Cancel) rather than resuming. Missing means on. */
  askOnStartup?: boolean;
  /**
   * The Nurtur Products this repo serves, as an NT ticket names them (its Nurtur Product field). A ticket job for one
   * of them starts here without asking. Phase 1's stand-in for NOVA's repo registry; learnt as Nick picks repos.
   */
  products?: string[];
  /**
   * The deploy recipe, run in order in the repo's checkout once a job's PR merges: `ff-trunk` (fast-forward the
   * checkout's trunk to the merge commit), `run` (a command line, `<sha>` the merge commit) and `restart-self` (restart
   * ARIADNE from the checkout, last). No recipe: nothing is deployed, and the job says so.
   */
  deploy?: DeployStep[];
  /** After a merge: `auto` deploys at once, `card` asks first, `off` does nothing. Missing: `card` for a business repo, `off` for a personal one. */
  deployAfterMerge?: DeployMode;
}

/** When a merged PR deploys. Missing: `card` where the trunk is protected (a business repo, as `guardrailsOf` reads it), else `off`. */
export function deployModeOf(config: RepoConfig): DeployMode {
  const mode: unknown = config.deployAfterMerge;
  if (mode === undefined) return guardrailsOf(config).protectTrunk ? 'card' : 'off';
  if (mode === 'auto' || mode === 'card' || mode === 'off') return mode;
  throw new Error(`deployAfterMerge in repos.json is ${JSON.stringify(mode)}: it must be "auto", "card" or "off"`);
}

/**
 * The repo's recipe, checked: an empty list for none. Throws with why for a step the app doesn't know, a `run` with no
 * command, or a `restart-self` that isn't the last step (the app quits there). Never skips a step silently.
 */
export function recipeOf(config: RepoConfig): DeployStep[] {
  const steps: unknown = config.deploy ?? [];
  if (!Array.isArray(steps)) throw new Error('deploy in repos.json must be a list of steps');
  return steps.map((step: unknown, i): DeployStep => {
    const at = `deploy step ${i + 1} in repos.json`;
    const s = (typeof step === 'object' && step !== null ? step : {}) as Record<string, unknown>;
    if (s['type'] === 'ff-trunk') return { type: 'ff-trunk' };
    if (s['type'] === 'restart-self') {
      if (i !== steps.length - 1) throw new Error(`${at} is restart-self: it must be the last step, as the app quits there`);
      return { type: 'restart-self' };
    }
    if (s['type'] === 'run') {
      const command = s['command'];
      if (typeof command !== 'string' || !command.trim()) throw new Error(`${at} is run, with no command`);
      return { type: 'run', command };
    }
    throw new Error(`${at} has type ${JSON.stringify(s['type'])}: it must be ff-trunk, run or restart-self`);
  });
}

/** The name Nick uses for a repo: its `name` in repos.json, or its folder's. */
export function repoNameOf(repoPath: string, config: RepoConfig): string {
  return config.name ?? (repoPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || repoPath);
}

/**
 * The one folder every job's worktrees go under (jobs/), and the repos the app clones (repos/). Jobs made before it
 * keep the worktree paths they were saved with.
 */
export function workRoot(dataDir: string): string {
  return join(dataDir, 'work');
}

/** The one question the app asks when it adds or clones a repo. */
export const REPO_KIND_QUESTION = 'Business repo or personal?';

/** The guardrails a new repo's entry starts with. Each can be changed later on its own. */
export function guardrailsFor(kind: RepoKind): Required<Pick<RepoConfig, 'protectTrunk' | 'askOnStartup'>> {
  const on = kind === 'business';
  return { protectTrunk: on, askOnStartup: on };
}

/** A repo's guardrails as they apply: an entry without them is treated as a business repo. */
export function guardrailsOf(config: RepoConfig): { protectTrunk: boolean; askOnStartup: boolean } {
  return { protectTrunk: config.protectTrunk ?? true, askOnStartup: config.askOnStartup ?? true };
}

/**
 * `test` tests the change; `testFile` runs the test files named after it, for a test a step has just written (needed
 * when `test` takes a range, which can't take a file). `<base>` in any command is the job's base commit.
 */
export const COMMAND_KINDS = ['test', 'testFile', 'lint', 'typecheck', 'build'] as const;
export type RepoCommands = Partial<Record<(typeof COMMAND_KINDS)[number], string>>;

export const BASE_TOKEN = '<base>';

/** The job's commands: `<base>` filled in with its base commit. */
export function withBase(commands: RepoCommands, baseCommit: string): RepoCommands {
  const out: RepoCommands = {};
  for (const kind of COMMAND_KINDS) {
    const c = commands[kind];
    if (c !== undefined) out[kind] = c.split(BASE_TOKEN).join(baseCommit);
  }
  return out;
}

/** Allow rules for a repo's commands: each exactly, and with arguments after it (e.g. one test file). */
export function commandRules(commands: RepoCommands): string[] {
  return COMMAND_KINDS.flatMap((kind) => {
    const c = commands[kind]?.trim();
    return c ? [`Bash(${c})`, `Bash(${c} *)`] : [];
  });
}

/**
 * Variables that change what a program loads or runs. A command they prefix is never let through on its own: for
 * example `NODE_OPTIONS=--require=x.js` runs x.js before the tests.
 */
const LOADER_VARIABLES = /^(NODE_OPTIONS|NODE_PATH|PATH|PATHEXT|COMSPEC|LD_\w+|DYLD_\w+|BASH_ENV|ENV|SHELLOPTS|BASHOPTS|IFS|PS4|PROMPT_COMMAND|PYTHON\w*|PERL\w*|RUBY\w*|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|GIT_\w+|npm_config_\w+|NPM_CONFIG_\w+)$/i;

/**
 * One of the repo's commands with environment variables set before it, as a step runs it, e.g.
 * `WALL_REPORT=1 node backend/scripts/run-tests.js backend/x.test.js`. Claude Code's allow rules see past only a few
 * known-safe variables (docs: permissions, "Wrappers"), and a `*` rule that could match them would match any program,
 * so the app recognises this form itself: plain NAME=value assignments (none that changes what a program loads), then
 * exactly one of the repo's commands, then plain arguments. No operator, quote, substitution or redirect fits.
 */
export function isRepoCommandWithEnv(command: string, commands: RepoCommands): boolean {
  const m = /^((?:[A-Za-z_][A-Za-z0-9_]*=[\w.,:/@%+=-]* )+)(.+)$/.exec(command);
  if (!m?.[1] || !m[2]) return false;
  const names = m[1].trim().split(' ').map((a) => a.slice(0, a.indexOf('=')));
  if (names.some((n) => LOADER_VARIABLES.test(n))) return false;
  const rest = m[2];
  return COMMAND_KINDS.some((kind) => {
    const c = commands[kind]?.trim();
    if (!c) return false;
    if (rest === c) return true;
    return rest.startsWith(`${c} `) && /^(?: [\w.,:/@%+=-]+)+$/.test(rest.slice(c.length));
  });
}

export function repoKey(path: string): string {
  const p = resolve(path).replace(/\\/g, '/').replace(/\/$/, '');
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function loadAll(dataDir: string): Record<string, RepoConfig> {
  const file = join(dataDir, 'repos.json');
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, RepoConfig>) : {};
}

function saveAll(dataDir: string, all: Record<string, RepoConfig>): void {
  writeFileSync(join(dataDir, 'repos.json'), `${JSON.stringify(all, null, 2)}\n`);
}

function entryKey(all: Record<string, RepoConfig>, repoPath: string): string | null {
  return Object.keys(all).find((path) => repoKey(path) === repoKey(repoPath)) ?? null;
}

/** The repos that serve a Nurtur Product. */
export function reposForProduct(dataDir: string, product: string): { name: string; path: string }[] {
  const all = loadAll(dataDir);
  return knownRepos(dataDir).filter((r) => (all[r.path]?.products ?? []).some((p) => p.toLowerCase() === product.toLowerCase()));
}

/** Notes that a repo serves a product, so its next ticket starts there without asking. */
export function rememberProduct(dataDir: string, repoPath: string, product: string): void {
  const all = loadAll(dataDir);
  const key = entryKey(all, repoPath);
  const entry = key === null ? null : all[key];
  if (!entry || (entry.products ?? []).some((p) => p.toLowerCase() === product.toLowerCase())) return;
  entry.products = [...(entry.products ?? []), product];
  saveAll(dataDir, all);
}

/** Adds a repo to repos.json. Refused if it is already there: an entry is changed by hand, not replaced. */
export function addRepoEntry(dataDir: string, repoPath: string, entry: RepoConfig): void {
  const all = loadAll(dataDir);
  if (entryKey(all, repoPath) !== null) throw new Error(`${repoPath} is already in repos.json`);
  all[repoPath.replace(/\\/g, '/')] = entry;
  saveAll(dataDir, all);
}

/** Whether repos.json has an entry for the repo. */
export function hasRepoEntry(dataDir: string, repoPath: string): boolean {
  return entryKey(loadAll(dataDir), repoPath) !== null;
}

/** A repo's folder name: letters, digits, `.`, `_` and `-`, not starting with a dot. Never a path. */
export function isPlainRepoName(name: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(name) && !name.startsWith('.');
}

/**
 * The folder a clone gets: its name from the URL (`.../_git/<name>`, `.../<name>.git`), in the folder Nick chose, or
 * under the work root.
 */
export function cloneTarget(dataDir: string, url: string, parent?: string): { name: string; path: string } {
  const name = url.replace(/[\\/]+$/, '').split(/[\\/:]/).pop()?.replace(/\.git$/, '') ?? '';
  if (!isPlainRepoName(name)) throw new Error(`can't tell the repo's name from ${url}`);
  return { name, path: join(parent ?? join(workRoot(dataDir), 'repos'), name).replace(/\\/g, '/') };
}

/**
 * Clones a repo, into the folder Nick chose or under the work root, and adds it to repos.json with the guardrails for
 * its kind. git uses Nick's own credentials (its credential manager); the app holds none. `core.longpaths` is set in
 * the clone: a deep repo's checkout fails on Windows' 260-character limit without it. Returns the clone's path.
 */
export async function cloneRepo(
  exec: Exec,
  dataDir: string,
  url: string,
  kind: RepoKind,
  parent?: string,
): Promise<{ name: string; path: string }> {
  if (!/^(https:\/\/|git@|ssh:\/\/)\S+$/.test(url)) throw new Error("give the repo's https or ssh clone URL");
  if (parent !== undefined && !existsSync(parent)) throw new Error(`${parent} isn't there`);
  const target = cloneTarget(dataDir, url, parent);
  if (existsSync(target.path)) throw new Error(`${target.path} is already there: add it as a repo already cloned`);
  if (entryKey(loadAll(dataDir), target.path) !== null) throw new Error(`${target.path} is already in repos.json`);
  // `--` so a URL can never be read as an option.
  await run(exec, 'git', ['clone', '-c', 'core.longpaths=true', '--', url, target.path]);
  addRepoEntry(dataDir, target.path, { name: target.name, ...guardrailsFor(kind) });
  return target;
}

/**
 * Adds a repo Nick has already cloned to repos.json, with the guardrails for its kind. The folder must be the top of
 * a git checkout. Returns its name and path.
 */
export async function registerRepo(exec: Exec, dataDir: string, folder: string, kind: RepoKind): Promise<{ name: string; path: string }> {
  const path = resolve(folder).replace(/\\/g, '/');
  if (!existsSync(path)) throw new Error(`${path} isn't there`);
  if (entryKey(loadAll(dataDir), path) !== null) throw new Error(`${path} is already in repos.json`);
  const top = await run(exec, 'git', ['rev-parse', '--show-toplevel'], path).catch(() => '');
  if (repoKey(top) !== repoKey(path)) throw new Error(`${path} isn't the top of a git checkout`);
  const name = path.split('/').pop() ?? path;
  addRepoEntry(dataDir, path, { name, ...guardrailsFor(kind) });
  return { name, path };
}

/** The repos in repos.json, by the name Nick uses for each. */
export function knownRepos(dataDir: string): { name: string; path: string }[] {
  return namesOf(loadAll(dataDir));
}

function namesOf(all: Record<string, RepoConfig>): { name: string; path: string }[] {
  return Object.entries(all).map(([path, config]) => ({ name: repoNameOf(path, config), path }));
}

/**
 * `knownRepos` for the window, which must not break on a repos.json that is half-saved or hand-broken: a file that
 * can't be read or doesn't parse comes back as `{ error }` instead of throwing. A job's own config read
 * (`loadRepoConfig`) still throws on it.
 */
export function readKnownRepos(dataDir: string): { repos: { name: string; path: string }[] } | { error: string } {
  const file = join(dataDir, 'repos.json');
  if (!existsSync(file)) return { repos: [] };
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    return { error: `repos.json can't be read: ${err instanceof Error ? err.message : String(err)}` };
  }
  let all: unknown;
  try {
    all = JSON.parse(text);
  } catch (err) {
    return { error: `repos.json doesn't parse: ${err instanceof Error ? err.message : String(err)}` };
  }
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isObject(all)) {
    return { error: "repos.json doesn't parse: it should be an object, keyed by each repo's path" };
  }
  // Each entry too: a hand-edit can leave `"C:/r/tally": null`, which parses but has no settings to read.
  for (const [path, entry] of Object.entries(all)) {
    if (!isObject(entry) || (entry.name !== undefined && typeof entry.name !== 'string')) {
      return { error: `repos.json doesn't parse: the entry for ${path} should be an object, with a name in quotes if it has one` };
    }
  }
  return { repos: namesOf(all as Record<string, RepoConfig>) };
}

/**
 * The window's repo list: repos.json as it is now, or, while it doesn't parse, the last list that did, with the
 * reason. The next good save clears the reason.
 */
export function repoList(dataDir: string): () => { repos: { name: string; path: string }[]; error: string | null } {
  let last: { name: string; path: string }[] = [];
  return () => {
    const read = readKnownRepos(dataDir);
    if ('error' in read) return { repos: last, error: read.error };
    last = read.repos;
    return { repos: last, error: null };
  };
}

/**
 * Calls `onChange` whenever repos.json in the data folder is written, created, deleted or replaced, so the window
 * shows a repo added by hand or by another tool with no restart. It watches the folder, not the file: an editor that
 * saves by renaming a new file over the old one would end a watch on the file, and the file may not exist yet.
 * Other files in the folder (jobs.sqlite, control.json) are ignored. If the watch can't start or fails later, it
 * stops quietly: the app also rereads on window focus. Returns a function that closes the watch.
 */
export function watchRepos(dataDir: string, onChange: () => void): () => void {
  const isRepos = (name: string): boolean => (process.platform === 'win32' ? name.toLowerCase() : name) === 'repos.json';
  let closed = false;
  let watcher: ReturnType<typeof watch>;
  try {
    watcher = watch(dataDir, { persistent: true }, (_event, filename) => {
      if (!closed && filename !== null && isRepos(String(filename))) onChange();
    });
  } catch {
    return () => {};
  }
  const close = (): void => {
    if (closed) return;
    closed = true;
    watcher.close();
  };
  watcher.on('error', close);
  return close;
}

export function loadRepoConfig(dataDir: string, repoPath: string): RepoConfig {
  const all = loadAll(dataDir);
  const key = repoKey(repoPath);
  for (const [path, config] of Object.entries(all)) {
    if (repoKey(path) === key) return config;
  }
  return {};
}

/** The trunk for a new job: the repo's configured trunk, or the branch origin's HEAD points at. */
export async function resolveTrunk(exec: Exec, repoPath: string, config: RepoConfig): Promise<string> {
  if (config.trunk) return config.trunk;
  const r = await exec('git', ['ls-remote', '--symref', 'origin', 'HEAD'], { cwd: repoPath });
  const m = /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(r.stdout);
  if (r.code !== 0 || !m?.[1]) {
    throw new Error(`can't find the trunk of ${repoPath}: set "trunk" for it in repos.json (${(r.stderr || r.stdout).trim().slice(0, 200)})`);
  }
  return m[1];
}

/** Fetches the trunk from origin and returns the commit it is at. */
export async function fetchTrunk(exec: Exec, repoPath: string, trunk: string): Promise<string> {
  await run(exec, 'git', ['fetch', 'origin', `+refs/heads/${trunk}:refs/remotes/origin/${trunk}`], repoPath);
  return run(exec, 'git', ['rev-parse', `refs/remotes/origin/${trunk}`], repoPath);
}
