// Read-only commands that pass with no card (13 Dec 2026: a review step sat 30 minutes on a card for `wc -l` and
// `git -C <nuero> log` in a known repo). A short fixed list, on the job's own copy or a known repo; anything else goes
// on to the safety check and the card as before. Pure: the runner passes the folder and the repos' paths.
//
// A command passes only if every part does. Parts are split at `; | & newline` (quotes are ignored, so a quoted
// operator only makes an extra part: that can only add a card). Any redirection, backtick, `$(`, `${`, `$'`, brace or
// carriage return refuses the whole command (see UNSAFE), and so does any path-like word outside the folder and the
// known repos.

import { posix } from 'node:path';
import { CHANGE_REASONS, NOT_ALLOWED_ALONE, commandName, inside, normal } from './asking.js';
import { type Cwd, type JobPlaces, type Roots, cwdOf, rootsOf, within } from './jobplaces.js';

/** The reason logged on the job when one of these runs with no card. */
export const READ_ONLY_REASON = "a read-only command on the job's copy or a known repo";

const PROGRAMS = new Set(['wc', 'cat', 'head', 'tail', 'ls', 'rg', 'grep']);
const GIT_SUBS = new Set(['log', 'show', 'diff', 'status', 'blame']);
const WINGET_SUBS = new Set(['show', 'search', 'list']);

/** Flags that run a program or write a file, whichever sub-command they sit on. */
const REFUSED_FLAGS = /^(--output|--ext-diff|--textconv|--open-files-in-pager|--exec|--git-dir|--work-tree|--config-env|--pre|--pre-glob|--search-zip|--hostname-bin)(=|$)|^-O|^-z$/;

/**
 * Substitution, redirection and anything else that makes a command more than words and operators. Braces and `$'` are
 * expanded by the shell into words the check never sees (`{..,x}`, `$'\x2fetc'`).
 */
const UNSAFE = /[<>`\r{}]|\$[('"{]/;

interface Where {
  /** The step's folder, normal form. */
  folder: string;
  /** The folder and the known repos, normal form. */
  roots: string[];
  /** A multi-repo job: where each word really is, links followed (jobplaces.ts), from the step's folder, against the same roots. */
  real?: { cwd: Cwd; roots: Roots };
}

/**
 * The reason to run `command` with no card, or null when it isn't (every part) a listed read-only command on the copy or a known repo.
 * With `places` (a multi-repo job's, from its stored rows), a word is also taken where it really is, so a link inside the folder
 * that leads elsewhere does not make it the copy; with none, it is judged exactly as it always was.
 */
export function readOnlyWhy(command: string, folder: string, repos: string[], places?: JobPlaces | null): string | null {
  const f = normal(folder);
  const where: Where = { folder: f, roots: [f, ...repos.map(normal)], ...(places ? { real: { cwd: cwdOf(folder), roots: rootsOf([folder, ...repos]) } } : {}) };
  return check(command, where) ? READ_ONLY_REASON : null;
}

/** Whether every part is a listed read-only command, whatever its paths. For a card's why (cardReason). */
export function readOnlyParts(command: string): boolean {
  return check(command, null);
}

/**
 * The reason a card shows. A command that only reads is never described as an install or a change: when the safety check
 * says allow and local, and every part is a listed read-only one, a static rule's change reason is put as what it is.
 */
export function cardReason(must: string | null, verdictAllowsLocal: boolean, command: string): string | null {
  return must !== null && verdictAllowsLocal && CHANGE_REASONS.has(must) && readOnlyParts(command) ? NOT_ALLOWED_ALONE : must;
}

function check(command: string, where: Where | null): boolean {
  if (UNSAFE.test(command)) return false;
  const parts = command.split(/&&|\|\||[;|&\n]/);
  return parts.every((part) => checkPart(part, where));
}

function checkPart(part: string, where: Where | null): boolean {
  const words = part.split(/\s+/).map((w) => w.replace(/["']/g, '')).filter((w) => w !== '');
  const [program, ...args] = words;
  if (program === undefined || /[\\/]/.test(program)) return false;
  const name = commandName(program);
  if (name === 'git') return checkGit(args, where);
  if (name === 'winget') return WINGET_SUBS.has(args.find((a) => !a.startsWith('-')) ?? '') && args.every((a) => pathOk(a, where));
  if (!PROGRAMS.has(name)) return false;
  return args.every((a) => !REFUSED_FLAGS.test(a) && pathOk(a, where));
}

function checkGit(args: string[], where: Where | null): boolean {
  let i = 0;
  // The only option before the sub-command is -C <path>, and the path must be the copy or a known repo.
  while (args[i] === '-C') {
    const path = args[i + 1];
    if (path === undefined || !pathOk(path, where)) return false;
    i += 2;
  }
  if (!GIT_SUBS.has(args[i] ?? '')) return false;
  return args.slice(i + 1).every((a) => !REFUSED_FLAGS.test(a) && pathOk(a, where));
}

/** Whether a word is no path, or one inside the folder or a known repo. With no `where` (the program check alone), every word is. */
function pathOk(word: string, where: Where | null): boolean {
  if (where === null) return true;
  // `--flag=value` and `a=b`: each side is looked at.
  return word.split('=').every((w) => placeOk(w.replace(/\\/g, '/'), where));
}

function placeOk(w: string, where: Where): boolean {
  // A flag with no path in it, or an empty side of `--flag=value`.
  if (w === '' || (w.startsWith('-') && !w.includes('/'))) return true;
  return wordOk(w, where) && (where.real === undefined || within(w, where.real.cwd, where.real.roots));
}

/** What the word says: the same judgement for every job. */
function wordOk(w: string, { folder, roots }: Where): boolean {
  if (/^~|\$[A-Za-z_]|%[A-Za-z_]\w*%/.test(w)) return false;
  const absolute = /^[A-Za-z]:(\/|$)/.test(w) || w.startsWith('/');
  // `..` is resolved here too: `<repo>/../../.ssh` is not inside the repo.
  if (absolute) return roots.some((r) => inside(posix.normalize(normal(w)), r));
  if (w.split('/').includes('..')) {
    const resolved = posix.normalize(`${folder}/${w.toLowerCase()}`);
    return roots.some((r) => inside(resolved, r));
  }
  return true;
}
