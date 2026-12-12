// Each step's permissions, put in that run's --settings file. Rule syntax and precedence (deny, then ask, then
// allow; ask and deny apply to every part of a compound command) are from code.claude.com/docs/en/permissions.
// Tested on 2.1.332: with Bash allowed, `echo hi && git push`, `rm -f x` and an `rm` inside a for loop still raise a
// card; the reviewer's deny rule plus blockReadsOutsideWorkingDirectories refused Read, cat, grep -r and ls on the
// job's worktree.
//
// Steps run in acceptEdits mode, so edits inside the step's own folder go through. Anything a step's rules
// don't allow raises a card. Code steps run with --strict-mcp-config, so no MCP tool (Jira, email) is loaded.

import type { ClaudeStep } from '../core/machine.js';
import { type RepoCommands, commandRules } from './repos.js';

/** Reading and searching: no card in any step. */
export const READ_ONLY = [
  'Read',
  'Grep',
  'Glob',
  ...['status', 'diff', 'log', 'show', 'ls-files', 'rev-parse', 'blame', 'grep', 'describe', 'cat-file'].map(
    (c) => `Bash(git ${c} *)`,
  ),
  'Bash(git branch --show-current)',
  ...['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'pwd', 'echo', 'sort', 'uniq', 'diff', 'tree', 'which', 'file', 'stat', 'cut', 'basename', 'dirname', 'realpath', 'date'].map(
    (c) => `Bash(${c} *)`,
  ),
];

/**
 * The design's never-trust list: always a card, whatever else a step may do. Pushes, PRs, merges, deploys and
 * deletes; and anything that reaches out over the network, which is how a step could do something a customer sees.
 * Jira writes are MCP tools, which code steps don't load at all.
 */
export const NEVER_TRUST = [
  'Bash(git push *)',
  'Bash(git merge *)',
  'Bash(git rm *)',
  'Bash(git clean *)',
  'Bash(git reset --hard *)',
  'Bash(git branch -d *)',
  'Bash(git branch -D *)',
  'Bash(gh *)',
  'Bash(az *)',
  'Bash(rm *)',
  'Bash(rmdir *)',
  'Bash(del *)',
  'Bash(npm publish *)',
  'Bash(npm run deploy *)',
  'Bash(docker push *)',
  'Bash(kubectl *)',
  'Bash(terraform *)',
  'Bash(ssh *)',
  'Bash(scp *)',
  'Bash(rsync *)',
  'Bash(curl *)',
  'Bash(wget *)',
  // The Atlassian CLI writes to Jira as well as reading it. A build step may run any Bash, so this must be asked.
  'Bash(twg *)',
];

/**
 * Fetching the sites Nick linked in the request: pasting a link is his approval to read it, in every step of that job.
 * Any other site still raises a card. A domain rule matches that host only (docs: permissions), and a link often
 * redirects between the bare host and www (job-c2a323 fetched both at once), so each host gets its www twin.
 */
export function linkRules(request: string): string[] {
  const hosts = new Set<string>();
  for (const [link] of request.matchAll(/https?:\/\/[^\s<>"'()[\]]+/gi)) {
    let host: string;
    try {
      host = new URL(link).hostname.toLowerCase();
    } catch {
      continue;
    }
    const bare = host.replace(/^www\./, '');
    hosts.add(bare).add(`www.${bare}`);
  }
  return [...hosts].map((h) => `WebFetch(domain:${h})`);
}

/** POSIX form of an absolute path for a rule: C:\a\b becomes //c/a/b (docs: Windows paths are normalised). */
export function absoluteRulePath(path: string): string {
  const p = path.replace(/\\/g, '/').replace(/\/$/, '');
  const drive = /^([A-Za-z]):(\/.*)?$/.exec(p);
  return drive ? `//${drive[1]?.toLowerCase()}${drive[2] ?? ''}` : `/${p}`;
}

/**
 * A protected repo's deny rules: a step is refused these outright, with no card. Merging, approving, abandoning or
 * auto-completing a PR, through the CLIs, their REST calls or an MCP tool; bypassing or changing a branch policy; and
 * pushing or force-pushing to the trunk. `*` may stand anywhere in a rule, and a deny rule catches any part of a
 * compound command (docs: permissions). The app's own branch push and PR creation are app code, not step commands,
 * so these never touch them.
 */
export function trunkGuard(trunks: string[]): string[] {
  const pushes = trunks.flatMap((t) =>
    [` ${t}`, `:${t}`, `:refs/heads/${t}`, ` refs/heads/${t}`, ` +${t}`].flatMap((end) => [`Bash(git push *${end})`, `Bash(git push *${end} *)`]),
  );
  return [
    'Bash(gh pr merge *)',
    // A step never needs to review a PR on GitHub, and an approval can hide in any of review's flags.
    'Bash(gh pr review *)',
    'Bash(gh pr close *)',
    'Bash(gh api *merge*)',
    'Bash(gh api *reviews*)',
    'Bash(gh api *protection*)',
    'Bash(az repos pr update *)',
    'Bash(az repos pr set-vote *)',
    'Bash(az repos policy *)',
    'Bash(az devops invoke *)',
    'Bash(az rest *)',
    ...['curl', 'wget'].flatMap((c) => [`Bash(${c} *pullrequests*)`, `Bash(${c} *pulls*)`]),
    ...['merge', 'approve', 'vote', 'bypass', 'abandon', 'auto_complete', 'autocomplete'].map((w) => `mcp__*${w}*`),
    ...pushes,
  ];
}

export interface StepPermissionInput {
  /** The job's own worktree, with the brief and plan. The reviewer may not reach it. */
  jobWorktree: string;
  /** The repo's commands from repos.json: the only commands a reviewer may run beyond reading. */
  commands: RepoCommands;
  /** The trunks to guard when the repo protects its trunk (repos.json `protectTrunk`), or null when it doesn't. */
  protectedTrunks: string[] | null;
  /** The job's request: the sites it links to may be fetched without a card. */
  request: string;
  /**
   * An investigation's understand: the repos it may search, read-only. They get Read rules, never `--add-dir`: in
   * acceptEdits an added folder could be edited without a card. Edits there are denied outright.
   */
  searchRepos?: string[] | undefined;
}

export interface Permissions {
  allow: string[];
  ask: string[];
  deny: string[];
  blockReadsOutsideWorkingDirectories?: boolean;
}

export function stepPermissions(step: ClaudeStep, input: StepPermissionInput): Permissions {
  const base = baseRules(step, input);
  const p = { ...base, allow: [...base.allow, ...linkRules(input.request)] };
  return input.protectedTrunks === null ? p : { ...p, deny: [...p.deny, ...trunkGuard(input.protectedTrunks)] };
}

function baseRules(step: ClaudeStep, input: StepPermissionInput): Permissions {
  switch (step) {
    // A ticket read matches the never-trust twg rule, and ask beats allow, so the app answers a plain read itself
    // (approvals.ts isTicketRead) and every other twg command raises a card.
    // understand reads customer-written NT text, so it is the step most exposed to injected instructions: it may read
    // and nothing more. Any other command raises a card.
    case 'understand': {
      const repos = (input.searchRepos ?? []).map((r) => `${absoluteRulePath(r)}/**`);
      return { allow: [...READ_ONLY, ...repos.map((r) => `Read(${r})`)], ask: NEVER_TRUST, deny: repos.map((r) => `Edit(${r})`) };
    }
    // Every other step but the reviewers may run any command in its own worktree (job-c2a323's plan step asked to
    // screenshot its own mockup).
    case 'plan':
    case 'build':
    case 'fix':
      return { allow: [...READ_ONLY, 'Bash'], ask: NEVER_TRUST, deny: [] };
    case 'review':
    case 'recheck': {
      const job = `${absoluteRulePath(input.jobWorktree)}/**`;
      return {
        allow: [...READ_ONLY, ...commandRules(input.commands)],
        ask: NEVER_TRUST,
        deny: [`Read(${job})`, `Edit(${job})`],
        blockReadsOutsideWorkingDirectories: true,
      };
    }
  }
}
