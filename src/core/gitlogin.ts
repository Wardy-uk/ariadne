// git's login to a remote, pure. ARIADNE runs git in the background, where Git Credential Manager can't ask anything, so
// a remote git has no saved login for (a TFS or Azure DevOps Server one, usually) fails with an authentication error.
// This module recognises that failure, classifies a `git ls-remote --symref <remote> HEAD`, and words the steps that fix
// it from the remote's own URL: no host is written into the code, and nothing here ever suggests a token in git's
// config or in a file (the only config line is the credential provider, which holds no secret).

import { prHostOf } from './tfs.js';

/** The environment a background git runs with: no terminal prompt, and Git Credential Manager's own never opens. */
export const GIT_NO_PROMPT: Readonly<Record<string, string>> = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };

/** What every login message starts with, so the window can tell one from any other reason. */
export const GIT_LOGIN_LEAD = 'git has no saved login for';

const AUTH_PATTERNS: readonly RegExp[] = [
  /authentication failed/i,
  /could not read (username|password)/i,
  /terminal prompts disabled/i,
  /http basic: access denied/i,
  /requested url returned error: 40[13]\b/i,
  /logon failed/i,
  /is not authorized to access/i,
  /permission denied \(publickey/i,
];

/** Whether git's own words (stderr) say the remote refused, or never got, the login. */
export function isAuthFailure(text: string): boolean {
  return AUTH_PATTERNS.some((p) => p.test(text));
}

/** The first line with something on it, cut: what a failed git said, in one line. */
export function firstLine(text: string): string {
  const line = text.split(/\r?\n/).find((l) => l.trim() !== '') ?? '';
  return line.trim().replace(/^fatal:\s*/i, '').slice(0, 200);
}

/** The trunk a `git ls-remote --symref <remote> HEAD` answer names, or null when it names no HEAD. */
export function trunkOfLsRemote(stdout: string): string | null {
  return /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(stdout)?.[1] ?? null;
}

interface Parsed {
  kind: 'http' | 'ssh' | 'github' | 'other';
  /** `<scheme>://<host>` with its port, for an http(s) remote; the bare host for ssh. Never a user part. */
  origin: string;
  host: string;
  user: string;
  /** The remote with no user or password part, for a command that runs on the URL itself. */
  bare: string;
}

function parse(url: string): Parsed {
  const trimmed = url.trim();
  // scp-style: user@host:path
  const scp = /^([^@/\s]+)@([^:/\s]+):(?!\/\/)/.exec(trimmed);
  if (scp) {
    return { kind: 'ssh', origin: scp[2] ?? '', host: scp[2] ?? '', user: scp[1] ?? 'git', bare: `${scp[2]}:${trimmed.slice(scp[0].length)}` };
  }
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return { kind: 'other', origin: trimmed, host: trimmed, user: '', bare: trimmed };
  }
  const bare = `${u.protocol}//${u.host}${u.pathname}`;
  if (u.protocol === 'ssh:') return { kind: 'ssh', origin: u.hostname, host: u.hostname, user: u.username || 'git', bare };
  if (u.protocol === 'http:' || u.protocol === 'https:') {
    return { kind: prHostOf(trimmed) === 'github' ? 'github' : 'http', origin: `${u.protocol}//${u.host}`, host: u.host, user: '', bare };
  }
  return { kind: 'other', origin: trimmed, host: u.host || trimmed, user: '', bare };
}

/** The remote's own host, as it reads in a message: `<scheme>://<host>` for http(s), the host for ssh. */
export function remoteOrigin(url: string): string {
  return parse(url).origin;
}

/** The git that has `http.<url>.proactiveAuth`, which the token login below needs. */
export const GIT_PROACTIVE_AUTH_NEEDED = '2.46';

/** The numbers of `git --version`'s answer ("git version 2.47.1.windows.2"), or null when it isn't one. */
export function gitVersionOf(stdout: string): string | null {
  return /git version\s+(\d+(?:\.\d+){0,2})/.exec(stdout)?.[1] ?? null;
}

/** Whether a version (as `gitVersionOf` reads it) is older than 2.46. An unknown one isn't called old. */
export function gitTooOld(version: string | null | undefined): boolean {
  if (!version) return false;
  const have = version.split('.').map(Number);
  const need = GIT_PROACTIVE_AUTH_NEEDED.split('.').map(Number);
  for (let i = 0; i < need.length; i++) {
    const a = have[i] ?? 0;
    const b = need[i] ?? 0;
    if (a !== b) return a < b;
  }
  return false;
}

/**
 * The steps that give git a login to the remote, worded for its own URL. For an http(s) remote that isn't GitHub: git
 * 2.46 or later with Git Credential Manager; a personal access token with Code (read & write); Git Credential Manager
 * told to ask for it (`provider generic`) and not to try the Windows login (`allowWindowsAuth false`); git told to send
 * the token as Basic from the first request (`proactiveAuth basic`), or it negotiates NTLM, which TFS refuses; then one
 * `git ls-remote` in a terminal, where it can ask, so the login is saved in Windows Credential Manager. `target` is
 * what that command names: the remote's name in a repo's folder, or the URL itself where there is no folder yet.
 * `gitVersion`, when known, is what `git --version` said: below 2.46 the first step says to update.
 */
export function loginSteps(url: string, remote = 'origin', target: 'remote' | 'url' = 'remote', gitVersion: string | null = null): string[] {
  const p = parse(url);
  if (p.kind === 'github') return ['Sign in to GitHub with gh on the Setup screen.'];
  if (p.kind === 'ssh') {
    return [
      `git's ssh key isn't accepted by ${p.host}: add your public key to your account there, or load the key git uses into ssh-agent.`,
      `In a terminal, run \`ssh -T ${p.user}@${p.host}\` to see whether the key is accepted.`,
    ];
  }
  const named = target === 'url' ? p.bare : remote;
  const lsRemote = `git ls-remote --symref ${named} HEAD`;
  if (p.kind === 'other') {
    return [`In a terminal${target === 'url' ? '' : ' in the repo'}, run \`${lsRemote}\` and sign in when git asks.`];
  }
  const version = gitTooOld(gitVersion)
    ? `Update Git for Windows first: this is git ${gitVersion}, and git ${GIT_PROACTIVE_AUTH_NEEDED} or later is needed. Git for Windows includes Git Credential Manager.`
    : `Use git ${GIT_PROACTIVE_AUTH_NEEDED} or later with Git Credential Manager (check with \`git --version\`; Git for Windows includes both).`;
  return [
    version,
    `In ${p.origin}, create a personal access token with the Code (read & write) scope, in the collection the repo is in.`,
    `Run \`git config --global credential.${p.origin}.provider generic\`.`,
    `Run \`git config --global credential.${p.origin}.allowWindowsAuth false\`, so it doesn't try your Windows login.`,
    `Run \`git config --global http.${p.origin}.proactiveAuth basic\`: without it git negotiates NTLM, and the server refuses the login that way.`,
    `In a terminal${target === 'url' ? '' : ' in the repo'}, run \`${lsRemote}\`. When Git Credential Manager asks, enter any username (it can't be empty) and the token as the password. It saves them in Windows Credential Manager.`,
  ];
}

/** The whole message: the lead, then the steps numbered. `repo` is what the user calls the repo. */
export function loginMessage(url: string, remote: string, repo: string, target: 'remote' | 'url' = 'remote', gitVersion: string | null = null): string {
  const { lead, steps } = loginParts(url, remote, repo, target, gitVersion);
  const numbered = steps.length === 1 ? steps : steps.map((s, i) => `${i + 1}. ${s}`);
  return [lead, ...numbered, 'Then try again.'].join('\n');
}

/** A login message in its parts, for a screen that draws the steps as a list. */
export function loginParts(url: string, remote: string, repo: string, target: 'remote' | 'url' = 'remote', gitVersion: string | null = null): { lead: string; steps: string[] } {
  return { lead: loginLead(url, repo), steps: loginSteps(url, remote, target, gitVersion) };
}

/** The first line of a login message: which remote, and why a save is needed. */
export function loginLead(url: string, repo: string): string {
  const p = parse(url);
  const why = p.kind === 'http' || p.kind === 'other' ? " ARIADNE runs git in the background, where Git Credential Manager can't ask you, so save a login once:" : '';
  return `${GIT_LOGIN_LEAD} ${p.origin} (the remote of ${repo}).${why}`;
}

/**
 * Whether a failure's text is one of these login messages: bare (Start job's refusal) or after the machine's
 * "<step> failed: " (a stopped job's reason).
 */
export function isLoginMessage(text: string): boolean {
  return text.replace(/^[\w-]+ failed: /, '').startsWith(GIT_LOGIN_LEAD);
}

/** One `git ls-remote --symref <remote> HEAD`, classified. */
export type RemoteCheck =
  | { kind: 'ok'; trunk: string | null }
  | { kind: 'login'; url: string; remote: string; /** A clone that never happened: no folder, so the steps name the URL itself. */ onUrl?: boolean; /** What `git --version` said, when read: below 2.46 the steps start with updating Git. */ gitVersion?: string }
  | { kind: 'unreachable'; url: string; why: string }
  | { kind: 'no-remote'; why: string };

/** The checks that aren't `ok`: why a repo isn't added. */
export type RemoteProblem = Exclude<RemoteCheck, { kind: 'ok' }>;

/**
 * Classifies a finished `git ls-remote --symref <remote> HEAD`: it answered (with the trunk it names, or none), the
 * login was refused, or it couldn't be reached (no network, no such host, no such repo, anything else git said).
 */
export function remoteCheckOf(remote: string, url: string, result: { code: number; stdout: string; stderr: string }): RemoteCheck {
  if (result.code === 0) return { kind: 'ok', trunk: trunkOfLsRemote(result.stdout) };
  const text = result.stderr.trim() === '' ? result.stdout : result.stderr;
  if (isAuthFailure(text)) return { kind: 'login', url, remote };
  return { kind: 'unreachable', url, why: firstLine(text) || `git exited with code ${result.code}` };
}

/** What Add a repo says for a check that didn't pass, in plain words. A login one is `loginMessage`, with its steps. */
export function problemText(problem: RemoteProblem, repo: string): string {
  switch (problem.kind) {
    case 'login':
      return loginMessage(problem.url, problem.remote, repo, problem.onUrl ? 'url' : 'remote', problem.gitVersion ?? null);
    case 'unreachable':
      return `can't reach ${remoteOrigin(problem.url)} (the remote of ${repo}): ${problem.why}`;
    case 'no-remote':
      return problem.why;
  }
}
