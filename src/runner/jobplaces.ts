// Where a multi-repo job's step may work (D41, MR3; docs/multi-repo.md, "What may be edited", option C). The step's working
// folder is the plain job folder (the reviewer's, its own `<job>-review/`), and each repo is a worktree under it. The places
// are derived from the job's STORED workspace rows and nothing else: never from model text, a brief, a repos.json path or a
// command's arguments. A path is judged by where it really is: links are followed, and `..` is taken from where a link
// leads, as the kernel takes it. Only a multi-repo job gets places (`placesOf` is null for any other), so a single-repo
// job's decisions are untouched. Never throws, and a path it can't resolve is outside.

import { realpathSync } from 'node:fs';
import { posix } from 'node:path';
import type { Workspace } from '../store/store.js';
import { type RepoCommands, isRepoCommand, isRepoCommandWithEnv } from './repos.js';
import { folderNameOf, isMultiRepo, jobFolderOf, reviewCopyOf, reviewFolderOf } from './worktree.js';

/** A path as c:/a/b in lower case: drive, Git Bash (/c/a) and //c/a forms alike. */
export function normal(path: string): string {
  const p = path.replace(/\\/g, '/').replace(/\/+$/, '');
  const msys = /^\/\/?([A-Za-z])(\/.*)?$/.exec(p);
  return (msys ? `${msys[1]}:${msys[2] ?? ''}` : p).toLowerCase();
}

export function inside(path: string, folder: string): boolean {
  const p = path.replace(/\/+$/, '');
  return p === folder || p.startsWith(`${folder}/`);
}

/** What a path that can't be resolved becomes. It is inside nothing. */
export const UNRESOLVED = '?';

const DRIVE = /^[A-Za-z]:(\/|$)|^\/\/?[A-Za-z](\/|$)/;

/** The path a word names from `cwd` (a normal-form folder), links not followed, `..` taken from the words alone. */
export function lexOf(word: string, cwd: string): string {
  const w = word.replace(/\\/g, '/');
  if (w.includes('\0')) return UNRESOLVED;
  const drive = DRIVE.test(w);
  const base = drive ? normal(w) : w.startsWith('/') ? w : `${cwd}/${w}`;
  const out = posix.normalize(base).replace(/\/+$/, '').toLowerCase();
  // `..` past a drive's root leaves the drive: nothing there is inside anything.
  return (drive || /^[a-z]:/.test(cwd)) && !/^[a-z]:/.test(out) ? UNRESOLVED : out;
}

/**
 * The path a word names from `cwd` where it really is: each folder on the way that exists is replaced by its real path (a
 * junction or symlink by its target, an 8.3 short name by the long one), and `..` is taken from there, so `link/..` is the
 * parent of the folder the link leads to. What isn't there yet keeps the words after the last real folder. Normal form.
 */
export function realOf(word: string, cwd: string): string {
  try {
    const w = word.replace(/\\/g, '/');
    if (w.includes('\0')) return UNRESOLVED;
    const abs = DRIVE.test(w) ? normal(w) : w.startsWith('/') ? w : `${cwd}/${w}`;
    const [root = '', ...segs] = abs.split('/');
    let cur = root;
    for (const seg of segs) {
      if (seg === '' || seg === '.') continue;
      if (seg === '..') {
        const cut = cur.lastIndexOf('/');
        cur = cut < 0 ? cur : cur.slice(0, cut);
        continue;
      }
      const next = `${cur}/${seg}`;
      cur = existing(next) ?? next;
    }
    return normal(cur === '' ? '/' : cur);
  } catch {
    return UNRESOLVED;
  }
}

/** The real form of a path that is there, null when it isn't; anything else wrong with it throws, so the caller fails closed. */
function existing(path: string): string | null {
  try {
    return normal(realpathSync.native(path));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

/** Where a step stands: its folder as the words say (a shell's `cd` follows them) and as it really is. */
export interface Cwd {
  real: string;
  lexical: string;
}

export function cwdOf(folder: string): Cwd {
  return { real: realOf(folder, folder), lexical: normal(folder) };
}

/** Places a path may be in, in both readings. */
export interface Roots {
  real: string[];
  lexical: string[];
}

export function rootsOf(folders: string[]): Roots {
  return { real: folders.map((f) => realOf(f, f)), lexical: folders.map(normal) };
}

/**
 * Whether the place a word names from `cwd` is inside one of the roots: where it really is, always; and where its words put it
 * too when it has a `..` (the only way the two readings differ).
 */
export function within(word: string, cwd: Cwd, roots: Roots): boolean {
  const real = realOf(word, cwd.real);
  if (!roots.real.some((r) => inside(real, r))) return false;
  if (!word.replace(/\\/g, '/').split('/').includes('..')) return true;
  const lexical = lexOf(word, cwd.lexical);
  return roots.lexical.some((r) => inside(lexical, r));
}

/** Where the word leads from a cwd, in both readings: the step's place after a `cd` to it. */
export function moved(word: string, cwd: Cwd): Cwd {
  return { real: realOf(word, cwd.real), lexical: lexOf(word, cwd.lexical) };
}

export interface PlaceRepo {
  /** The repo's name: its subfolder in the job folder. */
  name: string;
  /** Where this step may use the repo: the builder's worktree, or the reviewer's copy of it. */
  folder: string;
  /** The repo's own commands from repos.json (`<base>` filled in). */
  commands: RepoCommands;
}

/** A multi-repo step's places: its working folder, and each repo's folder in it. */
export interface JobPlaces {
  folder: string;
  repos: PlaceRepo[];
}

/**
 * A multi-repo job's places from its stored rows (the primary first), for the builder's steps or, with `review`, the reviewer's:
 * `<job>-review/` and a copy per repo. Null for a job with one repo, which keeps its decisions exactly as they were.
 */
export function placesOf(rows: Workspace[], review: boolean, commandsOf: (row: Workspace) => RepoCommands): JobPlaces | null {
  const primary = rows[0];
  if (!primary || !isMultiRepo(rows)) return null;
  return {
    folder: review ? reviewFolderOf(primary) : jobFolderOf(primary),
    repos: rows.map((row) => ({ name: folderNameOf(row), folder: review ? reviewCopyOf(primary, row) : row.worktree, commands: commandsOf(row) })),
  };
}

/**
 * Whether a word names a place the check can't know: the shell fills in a variable (`$PWD`, `${X}`, `%TEMP%`), a home folder
 * (`~`) or a glob before the command sees it, so the words are not where the command goes. Such a word is outside. `glob`
 * also counts `*`, `?` and `[`, which matter only where they stand in for a folder (a cd or git target).
 */
export function unresolvable(word: string, glob: boolean): boolean {
  if (/[$`]|%[^%]*%|^~/.test(word)) return true;
  return glob && /[*?[]/.test(word);
}

/** The folder a `cd` or `git -C` may go to: the one the step is in, or somewhere in one of the job's own repo folders. */
export function ownFolder(word: string, cwd: Cwd, places: JobPlaces): boolean {
  if (unresolvable(word, true)) return false;
  const here = rootsOf([places.folder]);
  const hasDots = word.replace(/\\/g, '/').split('/').includes('..');
  const isHere = here.real.includes(realOf(word, cwd.real)) && (!hasDots || here.lexical.includes(lexOf(word, cwd.lexical)));
  return isHere || places.repos.some((repo) => within(word, cwd, rootsOf([repo.folder])));
}

/**
 * `cd <one of the job's repo folders> && <that repo's own command>`: a repo's command is allowed only in its own folder (an
 * allow rule can't see a `cd`, so the reviewer has none; the app recognises this form itself). The command is one of
 * that repo's, with plain arguments and at most plain NAME=value variables (repos.ts), never another repo's. Returns the repo's
 * name, or null.
 */
export function ownRepoCommand(command: string, places: JobPlaces): string | null {
  const m = /^cd ([\w.:/\\@%+-]+) && (.+)$/.exec(command);
  if (!m?.[1] || !m[2]) return null;
  const cwd = cwdOf(places.folder);
  for (const repo of places.repos) {
    if (!within(m[1], cwd, rootsOf([repo.folder]))) continue;
    return isRepoCommand(m[2], repo.commands) || isRepoCommandWithEnv(m[2], repo.commands) ? repo.name : null;
  }
  return null;
}
