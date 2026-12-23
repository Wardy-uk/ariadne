// The static half of Nick's rule for cards: a step's prompt always reaches him when it would leave the job's folder or
// is on the never-trust list, whatever the safety check says. whyAsk gives the reason in his words, or null when only
// the check can decide. It reads only prompts that already passed the step's own rules (permissions.ts), so a false
// alarm costs a card and nothing more; a miss would let the check wave through something it must not, so it errs wide.

import { posix } from 'node:path';
import type { Verdict } from '../core/job.js';
import { type Cwd, type JobPlaces, cwdOf, inside, moved, normal, ownFolder, rootsOf, unresolvable, within } from './jobplaces.js';

export { inside, normal };

/** Why a prompt with no static reason to ask still reaches Nick: what the safety check made of it. */
export function checkReason(verdict: Verdict): string {
  switch (verdict.call) {
    case 'deny':
      return 'the safety check thinks it could do harm';
    case 'ask':
      return 'it depends on something only you know';
    case 'allow':
      return verdict.local ? 'the safety check thinks it is safe' : "it reaches outside the job's copy";
    case 'none':
      return "the safety check couldn't tell whether it's safe";
  }
}

/**
 * Why a prompt must be shown to Nick, or null when the safety check may decide it. `folder` is the step's own copy; for a
 * multi-repo job it is the job folder, and `places` (from the job's stored rows, jobplaces.ts) also holds each Bash path to where
 * it really is and keeps `cd` and `git -C` to the job's own repo folders. With no `places`, nothing here is different.
 */
export function whyAsk(tool: string, input: Record<string, unknown>, folder: string, places?: JobPlaces | null): string | null {
  switch (tool) {
    case 'Bash': {
      if (typeof input['command'] !== 'string') return notCleared(tool);
      const why = whyAskCommand(input['command'], normal(folder));
      if (!places || (why !== null && why !== NOT_ALLOWED_ALONE)) return why;
      return whyAskPlaces(input['command'], folder, places) ?? why;
    }
    case 'WebFetch':
      return "it would reach a website that isn't linked in the request";
    case 'WebSearch':
      return 'it would search the internet';
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
      return "it would change a file outside the job's copy";
    case 'Read':
    case 'Grep':
    case 'Glob':
      return "it would read a file outside the job's copy";
    default:
      return notCleared(tool);
  }
}

function notCleared(tool: string): string {
  return `it wants to use ${tool}, which this step isn't cleared for`;
}

const REPO = 'it would change the shared repo';
const DOWNLOAD = 'it would download from the internet';
const INSTALL = 'it would install software on your machine';
const PUBLISH = 'it would publish or deploy something';
const SETTINGS = 'it would change settings on your machine';
const SHELL = "it runs a command through another shell, which the app can't read";
const OUTSIDE = "it would touch files outside the job's copy";
const UNREADABLE_DELETE = "it deletes a path the app can't read";
/** What a card says for a command that only reads but sits where the step's rules don't let it through alone (a winget search in a compound). */
export const NOT_ALLOWED_ALONE = "it runs a command this step isn't allowed to run without asking";
/** The reasons that say a command changes something: never the card's why for a command that only reads. */
export const CHANGE_REASONS: ReadonlySet<string> = new Set([REPO, DOWNLOAD, INSTALL, PUBLISH, SETTINGS]);

/** Commands that are never safe wherever they appear in a part of the command, even after xargs or a full path. */
const ANYWHERE: Record<string, string> = {
  curl: 'it would reach the internet',
  wget: 'it would reach the internet',
  'invoke-webrequest': 'it would reach the internet',
  'invoke-restmethod': 'it would reach the internet',
  iwr: 'it would reach the internet',
  irm: 'it would reach the internet',
  nc: 'it would reach the internet',
  telnet: 'it would reach the internet',
  ftp: 'it would reach the internet',
  ssh: 'it would reach another machine',
  scp: 'it would reach another machine',
  sftp: 'it would reach another machine',
  rsync: 'it would reach another machine',
  gh: 'it would act on GitHub or Azure DevOps',
  az: 'it would act on GitHub or Azure DevOps',
  // A plain ticket read never gets here: the app answers it first (approvals.ts isTicketRead).
  twg: 'it would write to Jira or Confluence',
};

const INSTALLERS = new Set(['winget', 'choco', 'scoop', 'apt', 'apt-get', 'brew', 'msiexec']);
const DEPLOYERS = new Set(['kubectl', 'terraform', 'helm']);
const MACHINE_SETTINGS = new Set(['setx', 'reg', 'netsh', 'schtasks']);
const DELETES = new Set(['rm', 'rmdir', 'rd', 'del', 'erase', 'unlink', 'shred']);
/** Commands that run the rest of their words as another command. */
const WRAPPERS = new Set(['env', 'sudo', 'nohup', 'time', 'command', 'exec', 'nice', 'xargs', 'timeout']);

function whyAskCommand(command: string, folder: string): string | null {
  // Split at every operator, subshell and substitution. Quotes are ignored, so a quoted `;` makes an extra part:
  // that can only add a card.
  // A winget look-up's NOT_ALLOWED_ALONE never hides a later part's install or download: it is the answer only if no
  // other part gives a reason.
  let alone = false;
  for (const part of command.split(/[;|&\n()`]+/)) {
    const why = whyAskPart(part, folder);
    if (why === NOT_ALLOWED_ALONE) alone = true;
    else if (why !== null) return why;
  }
  return alone ? NOT_ALLOWED_ALONE : null;
}

function whyAskPart(part: string, folder: string): string | null {
  // Redirections split words too, so `>/tmp/x` is read as the path it writes to.
  const words = part.split(/[\s"'<>]+/).filter((w) => w !== '');
  for (const w of words) {
    const why = ANYWHERE[commandName(w)];
    if (why !== undefined) return why;
  }
  const [name, ...args] = commandWords(words);
  if (name !== undefined) {
    const program = commandName(name);
    const why = whyAskProgram(program, args);
    if (why !== null) return why;
    const deletes = DELETES.has(program) || (program === 'git' && ['clean', 'rm'].includes(gitSub(args) ?? ''));
    if (deletes && args.some((a) => /[$%]/.test(a))) return UNREADABLE_DELETE;
  }
  return words.flatMap((w) => w.split('=')).some((w) => outside(w, folder)) ? OUTSIDE : null;
}

/** The words from the program on: env-var settings and wrappers such as xargs or timeout are dropped. */
function commandWords(words: string[]): string[] {
  let i = 0;
  while (i < words.length) {
    const w = words[i] ?? '';
    if (/^[A-Za-z_]\w*=/.test(w) || w.startsWith('-') || /^\d+[smhd]?$/.test(w) || WRAPPERS.has(commandName(w))) i++;
    else break;
  }
  return words.slice(i);
}

/** A program's own name: no folder, no .exe, lower case. */
export function commandName(word: string): string {
  return (word.replace(/\\/g, '/').split('/').pop() ?? '').replace(/\.exe$/i, '').toLowerCase();
}

function whyAskProgram(name: string, args: string[]): string | null {
  if (name === 'git') return whyAskGit(args);
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(name)) return whyAskPackages(name, args);
  if (['python', 'python3', 'py'].includes(name) && args[0] === '-m') return whyAskProgram(commandName(args[1] ?? ''), args.slice(2));
  if (['pip', 'pip3', 'pipx', 'gem', 'cargo'].includes(name) && args.includes('install')) return INSTALL;
  if (name === 'go' && ['install', 'get'].includes(args[0] ?? '')) return INSTALL;
  if (name === 'winget') return whyAskWinget(args);
  if (INSTALLERS.has(name)) return INSTALL;
  if (DEPLOYERS.has(name) || (name === 'docker' && args[0] === 'push')) return PUBLISH;
  if (MACHINE_SETTINGS.has(name)) return SETTINGS;
  if (['bash', 'sh', 'zsh', 'dash'].includes(name) && args.some((a) => a.startsWith('-') && a.includes('c'))) return SHELL;
  if (name === 'cmd' && args.some((a) => /^\/\/?[ck]$/i.test(a))) return SHELL;
  if (['powershell', 'pwsh', 'eval', 'wsl'].includes(name)) return SHELL;
  return null;
}

/** winget's look-ups only read; everything else it does (install, upgrade, source, settings, ...) changes the machine. */
function whyAskWinget(args: string[]): string {
  const sub = args.find((a) => !a.startsWith('-')) ?? args[0] ?? '';
  return ['show', 'search', 'list', '--version', '--info', '-?'].includes(sub) ? NOT_ALLOWED_ALONE : INSTALL;
}

/** git's subcommand: the first word that isn't an option or the value of -C or -c. */
function gitSub(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '-C' || a === '-c') i++;
    else if (!a.startsWith('-')) return a;
  }
  return undefined;
}

function whyAskGit(args: string[]): string | null {
  const sub = gitSub(args);
  if (sub === 'push') return REPO;
  if (sub === 'merge') return 'it would merge branches';
  if (sub === 'branch' && args.some((a) => ['-d', '-D', '--delete'].includes(a))) return 'it would delete a branch';
  if (['fetch', 'pull', 'clone', 'ls-remote', 'submodule'].includes(sub ?? '')) return DOWNLOAD;
  if (sub === 'config' && args.some((a) => a === '--global' || a === '--system')) return SETTINGS;
  return null;
}

function whyAskPackages(name: string, args: string[]): string | null {
  if (args.includes('-g') || args.includes('--global') || args[0] === 'global') return INSTALL;
  const sub = args.find((a) => !a.startsWith('-'));
  if (sub === undefined) return name === 'yarn' ? DOWNLOAD : null;
  if (['publish', 'unpublish', 'deprecate'].includes(sub)) return PUBLISH;
  if (['run', 'run-script'].includes(sub) && args.some((a) => /deploy|release|publish/i.test(a))) return PUBLISH;
  if (sub === 'config' && args.includes('set')) return SETTINGS;
  if (['install', 'i', 'ci', 'add', 'update', 'upgrade', 'up', 'login', 'adduser', 'install-test', 'it', 'dlx'].includes(sub)) return DOWNLOAD;
  return null;
}

/** Whether a word names a place outside the folder: another drive or folder, the home folder, or `..` out of it. */
function outside(word: string, folder: string): boolean {
  const w = word.replace(/\\/g, '/');
  if (/^(~|\$\{?home\b|\$\{?userprofile\b|%userprofile%|%homepath%|%appdata%|%localappdata%)/i.test(w)) return true;
  const absolute = /^[A-Za-z]:(\/|$)/.test(w) || /^\/\/?[A-Za-z]\//.test(w) || (w.startsWith('/') && !/^\/[A-Za-z?]$/.test(w));
  if (absolute) {
    if (/^\/dev\/(null|stdout|stderr)$/.test(w)) return false;
    return !inside(normal(w), folder);
  }
  return w.split('/').includes('..') && !inside(posix.normalize(`${folder}/${w.toLowerCase()}`), folder);
}

// A multi-repo job (D41, MR3). Everything above judges a word by what it says; here a word is also judged by where it really
// is, from where the step is standing, with links followed. `cd` and `git -C` (and `--git-dir`, `--work-tree`) may go only to
// the folder the step is in or one of the job's own repo folders (jobplaces.ts: read from the stored rows).

const CD = new Set(['cd', 'pushd', 'chdir']);

/** A word with no place in it: an option, an empty side, a null device, one of cmd's `/c` flags. */
function placeless(word: string): boolean {
  return word === '' || (word.startsWith('-') && !word.includes('/')) || /^\/dev\/(null|stdout|stderr)$/.test(word) || /^\/[A-Za-z?]$/.test(word);
}

/** The folders git is pointed at before its sub-command: every `-C`, `--git-dir` and `--work-tree`. */
function gitFolders(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '-C' || a === '--git-dir' || a === '--work-tree') {
      const value = args[i + 1];
      if (value !== undefined) out.push(value);
      i++;
    } else if (a === '-c') i++;
    else if (/^--(git-dir|work-tree)=/.test(a)) out.push(a.slice(a.indexOf('=') + 1));
    else if (!a.startsWith('-')) break;
  }
  return out;
}

function whyAskPlaces(command: string, folder: string, places: JobPlaces): string | null {
  const roots = rootsOf([places.folder]);
  // After a pipe, an `||`, a background `&`, a subshell or a substitution a `cd` may or may not have taken effect: the step
  // may then be standing in either place. After `&&`, `;` or a new line it has.
  const maybe = /[()`|&]/.test(command.replace(/&&/g, ' '));
  let cwds: Cwd[] = [cwdOf(folder)];
  for (const part of command.split(/[;|&\n()`]+/)) {
    const words = part.split(/[\s"'<>]+/).filter((w) => w !== '');
    let [name, ...args] = commandWords(words);
    if (name !== undefined && commandName(name) === 'builtin') [name, ...args] = args;
    const program = name === undefined ? '' : commandName(name);
    if (program === 'popd') return OUTSIDE;
    if (program === 'git') {
      for (const dir of gitFolders(args)) if (cwds.some((c) => !ownFolder(dir, c, places))) return OUTSIDE;
    }
    for (const piece of words.flatMap((w) => w.split('='))) {
      const slashed = piece.replace(/\\/g, '/');
      if (placeless(slashed)) continue;
      if (unresolvable(piece, false) || cwds.some((c) => !within(piece, c, roots))) return OUTSIDE;
    }
    if (CD.has(program)) {
      // A bare cd goes to the home folder; `cd -` to a folder this check has not seen.
      const target = args.find((a) => !a.startsWith('-'));
      if (target === undefined || cwds.some((c) => !ownFolder(target, c, places))) return OUTSIDE;
      const next = cwds.map((c) => moved(target, c));
      cwds = maybe ? [...cwds, ...next.filter((n) => !cwds.some((c) => c.real === n.real && c.lexical === n.lexical))] : next;
      if (cwds.length > 8) return OUTSIDE;
    }
  }
  return null;
}
