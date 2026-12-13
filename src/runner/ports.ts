// The engine's ports that aren't plain callbacks: the repo list and the approver. A host (the desktop app, NEURO, a
// test) supplies them to the Runner; without them the engine behaves as the desktop app always has. docs/engine.md
// names every port.

import type { Job } from '../core/job.js';
import { type RepoConfig, knownRepos, loadRepoConfig, repoKey, repoNameOf } from './repos.js';

/** A repo jobs may run in: the name Nick uses for it, and its checkout's path. */
export interface RepoEntry {
  name: string;
  path: string;
}

/**
 * The repo list: which repos jobs may run in, and each one's settings (trunk, setup, commands, guardrails, deploy).
 * The engine reads it whenever it needs it (a job added, a step started, a deploy planned), never caching it, so a
 * host may change it at any time. The desktop app's is `reposJson(dataDir)`: `<data>/repos.json`.
 */
export interface RepoSource {
  /** Every repo, by the name Nick uses. May throw while the list can't be read. */
  list(): RepoEntry[];
  /** One repo's settings, found by path (case ignored on Windows); `{}` for a repo the list doesn't name. May throw. */
  config(repoPath: string): RepoConfig;
}

/** `<data>/repos.json`, read fresh on every call, exactly as the engine always read it: the default. */
export function reposJson(dataDir: string): RepoSource {
  return {
    list: () => knownRepos(dataDir),
    config: (repoPath) => loadRepoConfig(dataDir, repoPath),
  };
}

/**
 * A repo list the host holds, keyed by each repo's path as repos.json is. Read through the getter on every call, so a
 * host can hand over a function returning its current list. Nothing is written to `<data>/repos.json`.
 */
export function hostRepos(entries: Record<string, RepoConfig> | (() => Record<string, RepoConfig>)): RepoSource {
  const all = (): Record<string, RepoConfig> => (typeof entries === 'function' ? entries() : entries);
  return {
    list: () => Object.entries(all()).map(([path, config]) => ({ name: repoNameOf(path, config), path })),
    config: (repoPath) => {
      const key = repoKey(repoPath);
      for (const [path, config] of Object.entries(all())) if (repoKey(path) === key) return config;
      return {};
    },
  };
}

/** What a step wants, as the host's approver sees it. */
export interface ApprovalAsk {
  job: Job;
  /** The step asking, e.g. build. */
  step: string;
  /** The tool, e.g. Bash, Write, WebFetch. */
  tool: string;
  /** The tool's input as Claude Code sent it, e.g. `{ command: 'npm test' }`. */
  input: Record<string, unknown>;
  /** What the card would show: the tool and its command, file or URL, whole. */
  summary: string;
  /** The step's own words for it, when it gave some. */
  description?: string;
  /** The folder the step runs in (its worktree, or the reviewer's copy). */
  folder: string;
}

/**
 * The approver's answer. `allow`: run it with no card, logged on the job as ran without asking, because `why`. `ask`:
 * show the card (with `why` as its reason), whatever the safety check says. `deny`: refuse it with no card, telling the
 * step `why`, logged on the job. `pass` (or null): the approver has no view, and the engine decides as it would with
 * none.
 */
export type ApproverAnswer =
  | { decision: 'allow'; why: string }
  | { decision: 'ask'; why?: string }
  | { decision: 'deny'; why: string }
  | { decision: 'pass' }
  | null;

/**
 * The host's trust model, asked before a card about each prompt a step raises. It is never asked about what must reach
 * Nick whatever anyone says (asking.ts's `whyAsk`: the never-trust list, leaving the step's folder, another shell, a
 * delete the engine can't read): those are always cards. One that throws is taken as `ask`.
 */
export type Approver = (ask: ApprovalAsk) => ApproverAnswer | Promise<ApproverAnswer>;
