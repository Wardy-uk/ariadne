// Per-repo settings, kept locally in <data>/repos.json, keyed by the repo's path:
//   { "C:/Users/NickW/Claude/nuero": { "trunk": "live", "commands": { "test": "npm test --workspace=backend" } } }
// A job always starts from a fresh fetch of the trunk, never from what the local checkout has checked out.

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type Exec, run } from './exec.js';

export interface RepoConfig {
  /** The branch jobs start from and PRs target. Default: the remote's HEAD branch. */
  trunk?: string;
  /**
   * A command line run in every new worktree before its first step, e.g. `npm ci`. The worktree is then removed
   * only through safe-remove.js, as setup may leave links in it.
   */
  setup?: string;
  /** The repo's own commands, run from the repo's root. Reviewers may run these and nothing else beyond reading. */
  commands?: RepoCommands;
}

export const COMMAND_KINDS = ['test', 'lint', 'typecheck', 'build'] as const;
export type RepoCommands = Partial<Record<(typeof COMMAND_KINDS)[number], string>>;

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

export function loadRepoConfig(dataDir: string, repoPath: string): RepoConfig {
  const file = join(dataDir, 'repos.json');
  if (!existsSync(file)) return {};
  const all = JSON.parse(readFileSync(file, 'utf8')) as Record<string, RepoConfig>;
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
