// Per-repo settings, kept locally in <data>/repos.json, keyed by the repo's path:
//   { "C:/Users/NickW/Claude/nuero": { "trunk": "live", "setup": "npm ci",
//     "commands": { "test": "bash scripts/pidev/quick-test.sh <base>..HEAD", "testFile": "node backend/scripts/run-tests.js" } } }
// A job always starts from a fresh fetch of the trunk, never from what the local checkout has checked out.

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type Exec, run } from './exec.js';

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
}

/** The one question the app asks when it adds or clones a repo. */
export const REPO_KIND_QUESTION = 'Business repo or personal?';
export type RepoKind = 'business' | 'personal';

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

export function repoKey(path: string): string {
  const p = resolve(path).replace(/\\/g, '/').replace(/\/$/, '');
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function loadAll(dataDir: string): Record<string, RepoConfig> {
  const file = join(dataDir, 'repos.json');
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, RepoConfig>) : {};
}

/** The repos in repos.json, by the name Nick uses for each. */
export function knownRepos(dataDir: string): { name: string; path: string }[] {
  return Object.entries(loadAll(dataDir)).map(([path, config]) => ({
    name: config.name ?? (path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path),
    path,
  }));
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
