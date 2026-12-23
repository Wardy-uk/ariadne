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

/** A command's ask rules: with arguments, and bare (`git pull` alone). */
const asked = (...commands: string[]): string[] => commands.flatMap((c) => [`Bash(${c} *)`, `Bash(${c})`]);

/**
 * The never-trust list: always a card, whatever the safety check says (asking.ts gives each one its reason, and a
 * test holds the two together). Pushes, PRs, merges, deploys, Jira writes, branch deletes; and anything that leaves
 * the job's folder: the network, installs, machine settings. That is how a step could do something a customer sees.
 */
export const NEVER_TRUST = [
  ...asked('git push', 'git merge', 'git branch -d', 'git branch -D', 'git branch --delete'),
  ...asked('git fetch', 'git pull', 'git clone', 'git ls-remote', 'git submodule', 'git config --global', 'git config --system'),
  ...asked('gh', 'az'),
  // The Atlassian CLI writes to Jira as well as reading it. A plain ticket read is let through (approvals.ts).
  ...asked('twg'),
  ...asked('npm publish', 'npm run deploy', 'docker push', 'kubectl', 'terraform', 'helm'),
  ...asked('ssh', 'scp', 'sftp', 'rsync', 'curl', 'wget'),
  ...asked('npm install', 'npm i', 'npm ci', 'npm add', 'npm update', 'npm login', 'npm config set'),
  ...asked('pnpm install', 'pnpm i', 'pnpm add', 'pnpm update', 'pnpm dlx', 'bun install', 'bun add'),
  ...asked('yarn install', 'yarn add', 'yarn up', 'yarn upgrade', 'yarn dlx', 'yarn global'),
  // Bare `yarn` installs; `yarn build` runs a script.
  'Bash(yarn)',
  ...asked('pip install', 'pip3 install', 'pipx install', 'python -m pip install', 'gem install', 'cargo install', 'go install', 'go get'),
  ...asked('winget', 'choco', 'scoop', 'apt', 'apt-get', 'brew', 'msiexec', 'setx', 'reg', 'netsh', 'schtasks'),
];

/**
 * Deletes and resets: they raise a prompt, but inside the job's copy the safety check may let them through with no
 * card (ND-615's `rm -rf build`). A path outside the copy, or one the app can't read, still asks Nick (asking.ts).
 */
export const CHECKED = [...asked('rm', 'rmdir', 'del', 'git rm', 'git clean', 'git reset --hard')];

/** Every step's ask rules: these always reach the app, which shows a card or lets them through (runner.ts decide). */
const ASK = [...NEVER_TRUST, ...CHECKED];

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

/**
 * One repo of a multi-repo job (D41, MR3), from the job's stored workspace rows and repos.json: never from a prompt. Its
 * folder is a worktree under the job folder.
 */
export interface RepoPermission {
  /** The repo's name: its subfolder in the job folder. */
  name: string;
  /** The builder's worktree of it, under the job folder. */
  worktree: string;
  /** Its main checkout: a step edits none (an Edit deny, whether or not the known-repo list has it). */
  repoPath: string;
  /** The trunks to guard when this repo protects its trunk (repos.json `protectTrunk`), or null when it doesn't. */
  protectedTrunks: string[] | null;
}

export interface StepPermissionInput {
  /**
   * The job's own worktree, with the brief and plan. The reviewer may not reach it. For a multi-repo job (`repos`) it is the
   * plain job folder, the builder's working folder, holding `.work-loop/` and a worktree per repo.
   */
  jobWorktree: string;
  /** The repo's commands from repos.json: the only commands a reviewer may run beyond reading. */
  commands: RepoCommands;
  /** The trunks to guard when the repo protects its trunk (repos.json `protectTrunk`), or null when it doesn't. */
  protectedTrunks: string[] | null;
  /** The job's request: the sites it links to may be fetched without a card. */
  request: string;
  /**
   * The folders every step may read: the known repos (for a planning job, the brief's folder too). They get Read
   * rules, never `--add-dir`: in acceptEdits an added folder could be edited without a card. Edits there are denied
   * outright.
   */
  readRepos?: string[] | undefined;
  /**
   * Only for a multi-repo job: every repo of it, the primary first. The trunk guard is then built per repo from each one's own
   * `protectedTrunks` (`protectedTrunks` above is the primary's and is not used), a repo's main checkout is denied edits even
   * when `readRepos` lacks it, and the reviewer gets no bare command rule: an allow rule can't see which folder a command runs
   * in, so a repo's commands are allowed only as `cd <its folder> && <its command>`, which the app recognises itself
   * (jobplaces.ts `ownRepoCommand`). Missing for a single-repo job, whose permissions are exactly as they were.
   */
  repos?: RepoPermission[] | undefined;
}

export interface Permissions {
  allow: string[];
  ask: string[];
  deny: string[];
  blockReadsOutsideWorkingDirectories?: boolean;
}

/**
 * Denied to every step in every repo, personal ones too: merging a PR is Nick's, done by the app's own code only for his
 * Merge (or his Merge when checks pass), never by a session.
 */
export const NEVER_A_STEP = ['Bash(gh pr merge *)', 'Bash(gh pr merge)'];

export function stepPermissions(step: ClaudeStep, given: StepPermissionInput): Permissions {
  const input = given.repos ? { ...given, readRepos: [...new Set([...(given.readRepos ?? []), ...given.repos.map((r) => r.repoPath)])] } : given;
  const base = baseRules(step, input);
  const guard = input.repos
    ? input.repos.flatMap((r) => (r.protectedTrunks === null ? [] : trunkGuard(r.protectedTrunks)))
    : input.protectedTrunks === null
      ? []
      : trunkGuard(input.protectedTrunks);
  return { ...base, allow: [...base.allow, ...linkRules(input.request)], deny: [...new Set([...base.deny, ...NEVER_A_STEP, ...guard])] };
}

/**
 * Read rules for the folders a step may read beyond its own, and Edit denies for them. A deny beats acceptEdits, so a
 * folder that holds the step's own folder (a brief in the home folder, or at a drive root, holds the data folder) gets
 * no Edit deny: the step must still write its handover files. An edit there outside its own folder still raises a
 * card, as any edit outside the working folder does.
 */
export function repoReadRules(input: Pick<StepPermissionInput, 'jobWorktree' | 'readRepos'>): { allow: string[]; deny: string[] } {
  const folders = (input.readRepos ?? []).map(absoluteRulePath);
  const own = absoluteRulePath(input.jobWorktree).toLowerCase();
  const holdsOwn = (f: string): boolean => own === f.toLowerCase() || own.startsWith(`${f.toLowerCase().replace(/\/$/, '')}/`);
  return { allow: folders.map((f) => `Read(${f}/**)`), deny: folders.filter((f) => !holdsOwn(f)).map((f) => `Edit(${f}/**)`) };
}

function baseRules(step: ClaudeStep, input: StepPermissionInput): Permissions {
  // Every step may read the known repos (13 Dec 2026: a review sat 30 minutes on a card to read another repo).
  const repos = repoReadRules(input);
  switch (step) {
    // A ticket read matches the never-trust twg rule, and ask beats allow, so the app answers a plain read itself
    // (approvals.ts isTicketRead) and every other twg command raises a card.
    // understand reads customer-written NT text, so it is the step most exposed to injected instructions: it may read
    // and nothing more. Any other command raises a card.
    // A planning job reads a brief Nick names, and the notes it links: as exposed as understand, so it gets understand's
    // rules. It reads the brief's folder and the known repos (readRepos) to size jobs and name repos, edits none of
    // them, and writes only its own .work-loop/.
    case 'understand':
    case 'plan-phase':
      return { allow: [...READ_ONLY, ...repos.allow], ask: ASK, deny: repos.deny };
    // Every other step but the reviewers may run any command in its own worktree (job-c2a323's plan step asked to
    // screenshot its own mockup).
    // Bring up to date takes fix's rules: the app fetches, merges and pushes, so those stay on the never-trust list,
    // and trunkGuard (added in stepPermissions) still denies a trunk push or a PR merge in a protected repo.
    case 'plan':
    case 'build':
    case 'fix':
    case 'update':
      return { allow: [...READ_ONLY, ...repos.allow, 'Bash'], ask: ASK, deny: repos.deny };
    case 'review':
    case 'recheck': {
      const job = `${absoluteRulePath(input.jobWorktree)}/**`;
      // A multi-repo reviewer is denied the builder's job folder and each repo worktree (they are under it, but the rows say
      // where they are), works in its own `<job>-review/`, and has no bare command rule (see `repos`).
      const worktrees = (input.repos ?? []).map((r) => `${absoluteRulePath(r.worktree)}/**`).filter((w) => w !== job);
      return {
        allow: [...READ_ONLY, ...repos.allow, ...(input.repos ? [] : commandRules(input.commands))],
        ask: ASK,
        deny: [...new Set([`Read(${job})`, `Edit(${job})`, ...worktrees.flatMap((w) => [`Read(${w})`, `Edit(${w})`]), ...repos.deny])],
        blockReadsOutsideWorkingDirectories: true,
      };
    }
  }
}
