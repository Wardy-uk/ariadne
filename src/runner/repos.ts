// Per-repo settings, kept locally in <data>/repos.json, keyed by the repo's path:
//   { "C:/path/to/neuro": { "trunk": "live", "setup": "npm ci",
//     "commands": { "test": "bash scripts/pidev/quick-test.sh <base>..HEAD", "testFile": "node backend/scripts/run-tests.js" } } }
// A job always starts from a fresh fetch of the trunk, never from what the local checkout has checked out.

import { existsSync, readFileSync, realpathSync, renameSync, watch, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { type Budget, parseBudget } from '../core/budget.js';
import { type DeployRecipe, checkRecipe } from '../core/deploy.js';
import { GIT_NO_PROMPT, type RemoteCheck, type RemoteProblem, firstLine, gitVersionOf, isAuthFailure, loginMessage, remoteCheckOf, trunkOfLsRemote } from '../core/gitlogin.js';
import type { DeployMode, RepoKind } from '../core/job.js';
import { DEFAULT_LOW_RISK, lowRiskProblem } from '../core/risk.js';
import { isOnPremTfs, isPlainRemoteName, prHostOf } from '../core/tfs.js';
import { type Exec, type ExecResult, run } from './exec.js';

export type { RepoKind };

export interface RepoConfig {
  /** What Nick calls the repo in the app's box, e.g. "neuro". Default: the folder's name. */
  name?: string;
  /** The branch jobs start from and PRs target. Default: the remote's HEAD branch. */
  trunk?: string;
  /**
   * A command line run in every new worktree before its first step, e.g. `npm ci`. The worktree is then removed
   * only through scripts/safe-remove/safe-remove.cjs, as setup may leave links in it.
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
   * How to put one commit live, for `ctl deploy <repo> <sha>` and a merged job's deploy: the command that answers the
   * live commit, and the ordered steps (src/core/deploy.ts). Data here, never a script in the repo. No recipe: a merged
   * job deploys nothing, and says so.
   */
  deploy?: DeployRecipe;
  /** After a merge: `auto` deploys at once, `card` asks first, `off` does nothing. Missing: `card` for a business repo, `off` for a personal one. */
  deployAfterMerge?: DeployMode;
  /**
   * The name of the git remote PRs go to (never a URL), and the one a job's trunk, its PR's merge state and Bring up to
   * date read. Missing: `origin`. Where PRs go (GitHub, cloud Azure DevOps, on-premises TFS) is read from that remote's
   * URL each time, so a repo whose remote moves to GitHub goes back to GitHub's flow with nothing else changed. Deploys
   * stay on origin. Add a repo sets it to `origin` for a TFS origin.
   */
  prRemote?: string;
  /**
   * The names of other git remotes that receive what the PR remote receives (src/runner/mirrors.ts): a job's branch
   * after it is pushed there, and the trunk after a merge, as a fast-forward only. Missing or empty: none, and nothing
   * changes. Read through `mirrorsOf`, which refuses a bad value.
   */
  mirrors?: string[];
  /**
   * What counts as a small change for ARIADNE (src/core/size.ts): more than `files` files or `lines` changed lines is
   * handed off to proper dev. Missing: 5 files and 200 lines. Read through `limitsOf`, which refuses a bad value.
   */
  small?: { files?: number; lines?: number };
  /**
   * Paths that are never small, as a deploy step's `when` list (`*` matches any characters, otherwise a prefix, a leading
   * `!` leaves a path out), added to the defaults (migrations, schema files, `.sql`).
   */
  neverSmall?: string[];
  /**
   * The limits of a multi-repo job as a whole, set on the job's PRIMARY repo (D41): `repos`, `files` and `lines`. Missing: 3 repos,
   * 12 files and 450 changed lines in total, however many repos there are. Each repo is held to its own `small` as well. Read
   * through `jobLimitsOf`, which refuses a bad value. Nick's, by hand: it is not among `repo-set`'s fields.
   */
  jobSmall?: { repos?: number; files?: number; lines?: number };
  /**
   * This repo's budget limits (src/core/budget.ts): `cost`, `retries`, `runMinutes`, `stepCost`, and `raiseBy`. They sit over
   * Options' and the history default, under a project's. Read through `budgetOf`, which refuses a bad value.
   */
  budget?: Budget;
  /**
   * This repo's own low-risk paths (src/core/risk.ts), in a deploy step's `when` syntax: they REPLACE the default list
   * (README.md, CLAUDE.md, AGENTS.md, docs/, other *.md outside src/). A job whose branch changes only these gets the cheaper
   * review row. Nick's, by hand: the app never writes it (it is not among `repo-set`'s fields). Read through `lowRiskOf`.
   */
  lowRisk?: string[];
}

/** The repo's low-risk paths: its own `lowRisk` list when it has one (replacing the default), else the default. `{ error }` for a bad list. */
export function lowRiskOf(config: RepoConfig): { patterns: string[] } | { error: string } {
  if (config.lowRisk === undefined) return { patterns: [...DEFAULT_LOW_RISK] };
  const problem = lowRiskProblem(config.lowRisk);
  return problem === null ? { patterns: [...config.lowRisk] } : { error: `lowRisk in repos.json: ${problem}` };
}

/** The repo's own budget, or null when it has none; `{ error }` (naming `budget`) for a value that isn't a limit. */
export function budgetOf(config: RepoConfig, name: string): { budget: Budget | null } | { error: string } {
  if (config.budget === undefined) return { budget: null };
  const parsed = parseBudget(config.budget, `repos.json's entry for ${name}`);
  return 'error' in parsed ? parsed : { budget: parsed.budget };
}

/** The repo's PR remote: `prRemote`, or `origin`. Throws on a name git could read as an option or a path. */
export function prRemoteOf(config: RepoConfig): string {
  const remote: unknown = config.prRemote;
  if (remote === undefined) return 'origin';
  if (typeof remote !== 'string' || !isPlainRemoteName(remote)) {
    throw new Error(`prRemote in repos.json is ${JSON.stringify(remote)}: it must be the name of one of the repo's git remotes, such as "origin"`);
  }
  return remote;
}

/**
 * The repo's mirrors: `[]` when there are none. Throws, naming `mirrors`, on a value that isn't a list, a name git could
 * read as an option or a path, a name twice, or the PR remote's own name (a remote can't mirror itself).
 */
export function mirrorsOf(config: RepoConfig): string[] {
  const value: unknown = config.mirrors;
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error(`mirrors in repos.json is ${JSON.stringify(value)}: it must be a list of git remote names, such as ["github"]`);
  }
  const prRemote = prRemoteOf(config);
  const seen = new Set<string>();
  for (const name of value as unknown[]) {
    if (typeof name !== 'string' || !isPlainRemoteName(name)) {
      throw new Error(`mirrors in repos.json has ${JSON.stringify(name)}: each must be the name of one of the repo's git remotes, such as "github"`);
    }
    if (name === prRemote) throw new Error(`mirrors in repos.json has "${name}", which is the PR remote: a mirror is another remote`);
    if (seen.has(name)) throw new Error(`mirrors in repos.json has "${name}" twice`);
    seen.add(name);
  }
  return [...(value as string[])];
}

/**
 * One repo as the window's Mirrors list shows it: its PR remote, its mirrors, and the checkout's other remotes (the ones a
 * mirror can be chosen from). `error` is why its `mirrors` or `prRemote` doesn't read, with the mirrors then empty.
 */
export interface RepoMirrorsRow {
  name: string;
  path: string;
  prRemote: string;
  mirrors: string[];
  otherRemotes: string[];
  error: string | null;
  /** The repo's own budget limits, when repos.json has them (shown read-only: the file is where they are edited). */
  budget?: Budget;
}

/** Every repo in repos.json as a `RepoMirrorsRow`. Never throws: a repo whose settings don't read carries its `error`. */
export async function repoMirrorRows(exec: Exec, dataDir: string): Promise<RepoMirrorsRow[]> {
  const rows: RepoMirrorsRow[] = [];
  for (const { name, path } of knownRepos(dataDir)) {
    let prRemote = 'origin';
    let mirrors: string[] = [];
    let error: string | null = null;
    let budget: Budget | null = null;
    try {
      const config = loadRepoConfig(dataDir, path);
      prRemote = prRemoteOf(config);
      mirrors = mirrorsOf(config);
      const own = budgetOf(config, name);
      if ('error' in own) error = own.error;
      else budget = own.budget;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    const remotes = existsSync(path) ? await remotesOf(exec, path) : [];
    rows.push({ name, path, prRemote, mirrors, otherRemotes: remotes.filter((r) => r !== prRemote), error, ...(budget ? { budget } : {}) });
  }
  return rows;
}

/** The names of a checkout's git remotes, plain ones only. Empty when git can't say. Never throws. */
export async function remotesOf(exec: Exec, repoPath: string): Promise<string[]> {
  const out = await run(exec, 'git', ['remote'], repoPath).catch(() => '');
  return out
    .split(/\r?\n/)
    .map((n) => n.trim())
    .filter((n) => n !== '' && isPlainRemoteName(n));
}

/**
 * Sets a repo's mirrors in repos.json, changing only that entry's `mirrors` key (an empty list removes it): every other
 * key and every other repo is written back as it was, through a temporary file and a rename. Refused, writing nothing,
 * for a list `mirrorsOf` refuses or one naming a remote the checkout doesn't have.
 */
export async function setMirrors(exec: Exec, dataDir: string, repoPath: string, mirrors: string[]): Promise<void> {
  const all = loadAll(dataDir);
  const key = entryKey(all, repoPath);
  const entry = key === null ? null : all[key];
  if (key === null || !entry) throw new Error(`${repoPath} isn't in repos.json`);
  const checked = mirrorsOf({ ...entry, mirrors });
  const have = await remotesOf(exec, repoPath);
  const missing = checked.find((m) => !have.includes(m));
  if (missing !== undefined) throw new Error(`the checkout at ${repoPath} has no remote called "${missing}" (it has ${have.join(', ') || 'none'})`);
  if (checked.length === 0) delete entry.mirrors;
  else entry.mirrors = checked;
  const file = join(dataDir, 'repos.json');
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(all, null, 2)}\n`);
  renameSync(temp, file);
}

/** When a merged PR deploys. Missing: `card` where the trunk is protected (a business repo, as `guardrailsOf` reads it), else `off`. */
export function deployModeOf(config: RepoConfig): DeployMode {
  const mode: unknown = config.deployAfterMerge;
  if (mode === undefined) return guardrailsOf(config).protectTrunk ? 'card' : 'off';
  if (mode === 'auto' || mode === 'card' || mode === 'off') return mode;
  throw new Error(`deployAfterMerge in repos.json is ${JSON.stringify(mode)}: it must be "auto", "card" or "off"`);
}

/**
 * The repo's recipe, checked (`checkRecipe`), or null for none. Throws with why for a recipe with anything wrong, so
 * a merged job's deploy fails before it runs, never skipping a step silently.
 */
export function recipeOf(config: RepoConfig): DeployRecipe | null {
  if (config.deploy === undefined) return null;
  const problem = checkRecipe(config.deploy);
  if (problem) throw new Error(`the deploy recipe in repos.json: ${problem}`);
  return config.deploy;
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
  return isRepoCommand(m[2], commands);
}

/** Exactly one of the repo's commands, then plain arguments: no variable, operator, quote, substitution or redirect. */
export function isRepoCommand(command: string, commands: RepoCommands): boolean {
  return COMMAND_KINDS.some((kind) => {
    const c = commands[kind]?.trim();
    if (!c) return false;
    if (command === c) return true;
    return command.startsWith(`${c} `) && /^(?: [\w.,:/@%+=-]+)+$/.test(command.slice(c.length));
  });
}

export function repoKey(path: string): string {
  const p = resolve(path).replace(/\\/g, '/').replace(/\/$/, '');
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

/**
 * `repoKey` by the path's real form, for comparing a path with what git reports (`--show-toplevel` gives the long
 * name, where a path may carry an 8.3 short one, as under C:\Users\RUNNER~1). A path that isn't there keeps `repoKey`.
 * Never a key: repos.json and jobs stay keyed by the path as given.
 */
export function realKey(path: string): string {
  try {
    return repoKey(realpathSync.native(path));
  } catch {
    return repoKey(path);
  }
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
): Promise<AddedRepo | RepoCheckFailed> {
  // Plain http only for an on-premises TFS, which some servers serve only on http.
  if (!/^(https:\/\/|git@|ssh:\/\/)\S+$/.test(url) && !(/^http:\/\/\S+$/.test(url) && isOnPremTfs(url))) {
    throw new Error("give the repo's https or ssh clone URL");
  }
  if (parent !== undefined && !existsSync(parent)) throw new Error(`${parent} isn't there`);
  const target = cloneTarget(dataDir, url, parent);
  if (existsSync(target.path)) throw new Error(`${target.path} is already there: add it as a repo already cloned`);
  if (entryKey(loadAll(dataDir), target.path) !== null) throw new Error(`${target.path} is already in repos.json`);
  // `--` so a URL can never be read as an option.
  const cloned = await exec('git', ['clone', '-c', 'core.longpaths=true', '--', url, target.path]);
  if (cloned.code !== 0) {
    const why = (cloned.stderr || cloned.stdout).trim();
    if (!isAuthFailure(why)) throw new Error(`git clone failed: ${why.slice(0, 500)}`);
    // Nothing is cloned, so there is no folder to run the steps in: they name the URL, and a terminal opens where the
    // clone would have gone (or in the data folder, when that isn't there yet).
    const into = dirname(target.path);
    const gitVersion = await gitVersionRead(exec);
    return { added: false, check: { kind: 'login', url, remote: 'origin', onUrl: true, ...(gitVersion ? { gitVersion } : {}) }, name: target.name, path: existsSync(into) ? into : dataDir };
  }
  // A clone's origin is the URL it was cloned from. What it says about the trunk is recorded, as for a repo already there.
  const tfs = isOnPremTfs(url);
  const check = await lsRemote(exec, target.path, 'origin', url);
  if (check.kind !== 'ok') return { added: false, check, name: target.name, path: target.path };
  addRepoEntry(dataDir, target.path, {
    name: target.name,
    ...guardrailsFor(kind),
    ...(tfs ? { prRemote: 'origin' } : {}),
    ...(check.trunk ? { trunk: check.trunk } : {}),
  });
  return { ...target, ...(tfs ? { prRemote: 'origin' } : {}), ...(check.trunk ? { trunk: check.trunk } : {}) };
}

/**
 * A repo Add a repo just added. `prRemote` is set (to `origin`) when its origin is on an on-premises TFS, and written
 * into its entry; `otherTfsRemote` names another of its remotes that is, which the app leaves to Nick (a repo mirrored
 * the other way round would send its PRs to the wrong host).
 */
export interface AddedRepo {
  name: string;
  path: string;
  prRemote?: string;
  otherTfsRemote?: string;
  /** The trunk the remote named, recorded in its entry; missing when the remote answered but named no HEAD. */
  trunk?: string;
  /**
   * The checkout's other git remotes (not the PR remote), when it has any: Add a repo offers "also keep a copy in <remote>"
   * for each, which sets `mirrors`. Missing with one remote, and for a fresh clone (which has only origin).
   */
  otherRemotes?: string[];
}

/**
 * A repo Add a repo did not add, because its remote didn't pass the check: git has no saved login for it, it can't be
 * reached, or the checkout has no remote. Nothing is written to repos.json. `path` is the folder a terminal opens in.
 */
export interface RepoCheckFailed {
  added: false;
  check: RemoteProblem;
  name: string;
  path: string;
}

export function isCheckFailed(result: AddedRepo | RepoCheckFailed): result is RepoCheckFailed {
  return 'added' in result;
}

/** The line Add a repo's message gains for a TFS repo, or null for any other. */
export function tfsAddedLine(repo: AddedRepo): string | null {
  if (repo.prRemote !== undefined) {
    return `Its remote is on TFS, so its PRs open through TFS's create-PR page (prRemote: ${repo.prRemote}). Pushing uses your own git login to TFS.`;
  }
  if (repo.otherTfsRemote !== undefined) {
    return `Its remote ${repo.otherTfsRemote} is on TFS, but origin isn't: for its PRs to go to TFS, add "prRemote": "${repo.otherTfsRemote}" to its entry in repos.json.`;
  }
  return null;
}

/**
 * Adds a repo Nick has already cloned to repos.json, with the guardrails for its kind. The folder must be the top of
 * a git checkout. Its origin is asked first, in the background with no prompt (`checkRemoteLogin`): only one that
 * answers is added, with the trunk it named. Returns its name and path, and whether its PRs go to TFS; or why it wasn't
 * added (`RepoCheckFailed`), and Add a repo again, once that is put right, is the check again.
 */
export async function registerRepo(exec: Exec, dataDir: string, folder: string, kind: RepoKind): Promise<AddedRepo | RepoCheckFailed> {
  const path = resolve(folder).replace(/\\/g, '/');
  if (!existsSync(path)) throw new Error(`${path} isn't there`);
  if (entryKey(loadAll(dataDir), path) !== null) throw new Error(`${path} is already in repos.json`);
  const top = await run(exec, 'git', ['rev-parse', '--show-toplevel'], path).catch(() => '');
  if (top === '' || realKey(top) !== realKey(path)) throw new Error(`${path} isn't the top of a git checkout`);
  // Named from git's own (long) form of the top, so a folder given as an 8.3 short name isn't called MEMBER~1.
  const name = top.replace(/\\/g, '/').replace(/\/$/, '').split('/').pop() || (path.split('/').pop() ?? path);
  const check = await checkRemoteLogin(exec, path, 'origin');
  if (check.kind !== 'ok') return { added: false, check, name, path };
  const tfs = await tfsRemotes(exec, path);
  const prRemote = tfs.includes('origin') ? 'origin' : undefined;
  const other = prRemote === undefined ? tfs[0] : undefined;
  addRepoEntry(dataDir, path, { name, ...guardrailsFor(kind), ...(prRemote ? { prRemote } : {}), ...(check.trunk ? { trunk: check.trunk } : {}) });
  const otherRemotes = (await remotesOf(exec, path)).filter((r) => r !== (prRemote ?? 'origin'));
  return {
    name,
    path,
    ...(prRemote ? { prRemote } : {}),
    ...(other ? { otherTfsRemote: other } : {}),
    ...(check.trunk ? { trunk: check.trunk } : {}),
    ...(otherRemotes.length > 0 ? { otherRemotes } : {}),
  };
}

/**
 * Asks a remote for its HEAD, from the repo's folder, in the background: `git ls-remote --symref <remote> HEAD` with
 * prompts off (`GIT_NO_PROMPT`), so it never waits on a login nobody can type. Classified by `remoteCheckOf`: it
 * answers (with the trunk it names, or none), it refuses the login, it can't be reached, or the repo has no such remote.
 */
export async function checkRemoteLogin(exec: Exec, repoPath: string, remote = 'origin'): Promise<RemoteCheck> {
  const url = await remoteUrlOf(exec, repoPath, remote).catch(() => null);
  if (url === null) return { kind: 'no-remote', why: `${repoPath} has no remote ${remote}` };
  return lsRemote(exec, repoPath, remote, url);
}

async function lsRemote(exec: Exec, repoPath: string, remote: string, url: string): Promise<RemoteCheck> {
  try {
    const check = remoteCheckOf(remote, url, await exec('git', ['ls-remote', '--symref', remote, 'HEAD'], { cwd: repoPath, env: noPromptEnv() }));
    // The steps need git 2.46 or later: a login problem carries the version, so they can say to update first.
    if (check.kind !== 'login') return check;
    const version = await gitVersionRead(exec);
    return version ? { ...check, gitVersion: version } : check;
  } catch (err) {
    return { kind: 'unreachable', url, why: err instanceof Error ? err.message : String(err) };
  }
}

/** The numbers of `git --version` (2.47.1), or null when git can't say. Never throws. */
export async function gitVersionRead(exec: Exec): Promise<string | null> {
  try {
    const r = await exec('git', ['--version']);
    return r.code === 0 ? gitVersionOf(r.stdout) : null;
  } catch {
    return null;
  }
}

/** The process's environment with git's prompts off. */
function noPromptEnv(): NodeJS.ProcessEnv {
  return { ...process.env, ...GIT_NO_PROMPT };
}

/** The repo's remotes on an on-premises TFS, origin first. Any remote that can't be read is left out. */
async function tfsRemotes(exec: Exec, repoPath: string): Promise<string[]> {
  const names = (await run(exec, 'git', ['remote'], repoPath).catch(() => ''))
    .split(/\r?\n/)
    .map((n) => n.trim())
    .filter(isPlainRemoteName);
  const out: string[] = [];
  for (const remote of ['origin', ...names.filter((n) => n !== 'origin')]) {
    const url = await remoteUrlOf(exec, repoPath, remote).catch(() => null);
    if (url !== null && isOnPremTfs(url)) out.push(remote);
  }
  return out;
}

/**
 * A remote's URL, by its name. `git remote get-url` gives it as git reaches it, with `insteadOf` rules applied; when
 * that isn't a PR host the app knows, the URL as configured (`remote.<name>.url`) is read too, and taken if it is one,
 * since an `insteadOf` rule may point a TFS URL at somewhere else (a mirror, or a test's local repo). Throws when the
 * repo has no such remote.
 */
export async function remoteUrlOf(exec: Exec, repoPath: string, remote: string): Promise<string> {
  if (!isPlainRemoteName(remote)) throw new Error(`"${remote}" isn't a git remote's name (prRemote in repos.json)`);
  const r = await exec('git', ['remote', 'get-url', remote], { cwd: repoPath });
  if (r.code !== 0 || r.stdout.trim() === '') throw new Error(`the repo has no remote "${remote}" (prRemote in repos.json)`);
  const reached = r.stdout.trim();
  if (prHostOf(reached) !== null) return reached;
  const configured = await exec('git', ['config', '--get', `remote.${remote}.url`], { cwd: repoPath }).catch(() => null);
  const url = configured?.code === 0 ? configured.stdout.trim() : '';
  return url !== '' && prHostOf(url) !== null ? url : reached;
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

/** The trunk for a new job: the repo's configured trunk, or the branch the remote's HEAD points at (origin by default). */
export async function resolveTrunk(exec: Exec, repoPath: string, config: RepoConfig, remote = 'origin'): Promise<string> {
  if (config.trunk) return config.trunk;
  await checkRemote(exec, repoPath, remote);
  const r = await exec('git', ['ls-remote', '--symref', remote, 'HEAD'], { cwd: repoPath, env: noPromptEnv() });
  const trunk = trunkOfLsRemote(r.stdout);
  if (r.code === 0 && trunk) return trunk;
  if (r.code !== 0) {
    const why = (r.stderr || r.stdout).trim();
    // Setting "trunk" would only move the failure to the first fetch: the login is what's missing.
    if (isAuthFailure(why)) {
      const url = await remoteUrlOf(exec, repoPath, remote).catch(() => remote);
      throw new Error(loginMessage(url, remote, repoNameOf(repoPath, config), 'remote', await gitVersionRead(exec)));
    }
    throw new Error(`can't reach the remote ${remote} of ${repoPath}: ${firstLine(why) || `git exited with code ${r.code}`}`);
  }
  // The remote answers but names no HEAD: only then is "trunk" the fix.
  throw new Error(`can't find the trunk of ${repoPath}: set "trunk" for it in repos.json (the remote ${remote} names no HEAD)`);
}

/** Where a remote's trunk is fetched to: `refs/remotes/<remote>/<trunk>`. */
export function trunkRef(trunk: string, remote = 'origin'): string {
  return `refs/remotes/${remote}/${trunk}`;
}

/**
 * Fetches the trunk from the remote (origin by default) and returns the commit it is at. A remote other than origin is
 * checked to be one of the repo's first: git would otherwise read an unknown name as a path. (Without origin, git's
 * own fetch fails, saying so.)
 */
export async function fetchTrunk(exec: Exec, repoPath: string, trunk: string, remote = 'origin'): Promise<string> {
  await checkRemote(exec, repoPath, remote);
  const fetched = await fetchWithRetry(exec, repoPath, ['fetch', remote, `+refs/heads/${trunk}:${trunkRef(trunk, remote)}`]);
  if (fetched.code !== 0) {
    const why = (fetched.stderr || fetched.stdout).trim();
    if (isAuthFailure(why)) {
      const url = await remoteUrlOf(exec, repoPath, remote).catch(() => remote);
      throw new Error(loginMessage(url, remote, repoPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? repoPath, 'remote', await gitVersionRead(exec)));
    }
    throw new Error(`git fetch failed: ${why.slice(0, 500)}`);
  }
  return run(exec, 'git', ['rev-parse', trunkRef(trunk, remote)], repoPath);
}

/** What git says when another process (an editor's auto-fetch, another session) updated the same ref at the same moment. */
const REF_RACE = /incorrect old value provided|cannot lock ref|Unable to create '[^']*\.lock'/i;
const FETCH_TRIES = 4;

/** Runs the fetch, trying again a moment later when it only lost a race for the ref: nothing else about it changes. */
async function fetchWithRetry(exec: Exec, repoPath: string, args: string[]): Promise<ExecResult> {
  let result = await exec('git', args, { cwd: repoPath, env: noPromptEnv() });
  for (let attempt = 1; attempt < FETCH_TRIES && result.code !== 0 && REF_RACE.test(`${result.stderr}${result.stdout}`); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
    result = await exec('git', args, { cwd: repoPath, env: noPromptEnv() });
  }
  return result;
}

/** Throws, naming it, unless `remote` is a plain name and one of the repo's remotes. Origin is left to git. */
async function checkRemote(exec: Exec, repoPath: string, remote: string): Promise<void> {
  if (remote !== 'origin') await remoteUrlOf(exec, repoPath, remote);
}
