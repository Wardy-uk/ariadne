// What counts as a small change, decided from the work and never from the agent's word. Pure: the runner reads the
// diff (git numstat) or a plan's file list and passes the text in; this measures it against the limits.
//
// The limits (Nick, 14 Dec 2026): more than 5 files, or about 200 changed lines (added plus deleted), any migration or
// schema file, or more than one repo is not small: it goes to proper dev. A repo changes them in repos.json:
//   "small": { "files": 5, "lines": 200 }, "neverSmall": ["db/*", "!db/seed/*"]
// Lock files and generated files count toward neither files nor lines. The patterns are a deploy step's `when` rules
// (src/core/deploy.ts): `*` matches any characters and makes the entry match the whole path, otherwise it is a prefix,
// and a leading `!` leaves a path out.

import { matchesWhen, pathMatches } from './deploy.js';

export interface SizeLimits {
  /** More than this many files is not small; null is no limit (a project's Options setting). */
  files: number | null;
  /** More than this many changed lines (added plus deleted) is not small; null is no limit. */
  lines: number | null;
  /** More than this many repos (the job's own plus the others a plan names) is not small; null is no limit. */
  repos: number | null;
  /** Paths that are never small, as a `when` list. The defaults and the repo's own, together. Whatever the other limits say. */
  neverSmall: string[];
}

export const DEFAULT_FILES = 5;
export const DEFAULT_LINES = 200;
export const DEFAULT_REPOS = 1;

/** Migrations and schema files are never small, whatever their size. Both cases are listed: the patterns are case-sensitive. */
export const DEFAULT_NEVER_SMALL: readonly string[] = ['*migration*', '*Migration*', '*schema*', '*Schema*', '*.sql', '*.prisma'];

export const DEFAULT_LIMITS: SizeLimits = { files: DEFAULT_FILES, lines: DEFAULT_LINES, repos: DEFAULT_REPOS, neverSmall: [...DEFAULT_NEVER_SMALL] };

/** A project's own limits (Options, settings.json's `sizeLimits`): a field missing inherits, `null` is no limit. */
export interface ProjectSizeLimits {
  files?: number | null;
  lines?: number | null;
  repos?: number | null;
}

export const PROJECT_LIMIT_FIELDS = ['files', 'lines', 'repos'] as const;

/** A project's limits as the file or the window gives them: known fields only, each a whole number above 0 or null. The why names the field. */
export function parseProjectLimits(value: unknown): { limits: ProjectSizeLimits } | { error: string } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { error: 'should be { "files": 5, "lines": 200, "repos": 1 }, with null for no limit' };
  const limits: ProjectSizeLimits = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (!(PROJECT_LIMIT_FIELDS as readonly string[]).includes(key)) return { error: `"${key}" isn't a limit: only files, lines and repos are read` };
    if (v === undefined) continue;
    if (v !== null && (typeof v !== 'number' || !Number.isInteger(v) || v < 1)) {
      return { error: `"${key}" is ${JSON.stringify(v)}: a whole number above 0, or no limit` };
    }
    limits[key as keyof ProjectSizeLimits] = v;
  }
  return { limits };
}

/** Lock files and generated files: counted in neither files nor lines. */
export const EXCLUDED: readonly string[] = [
  '*package-lock.json',
  '*yarn.lock',
  '*pnpm-lock.yaml',
  '*packages.lock.json',
  '*.min.js',
  '*.min.css',
  '*.map',
  '*/dist/*',
  'dist/*',
  '*.Designer.cs',
  '*.g.cs',
  '*.generated.*',
];

/** Whether a path is a lock or generated file. Separators are read as `/`. */
export function isExcluded(path: string): boolean {
  const p = path.replace(/\\/g, '/');
  return EXCLUDED.some((pattern) => pathMatches(pattern, p));
}

/**
 * The repo's limits as repos.json gives them over the defaults, or why they can't be read: never the default in their
 * place. A project's own limits (`project`, already checked) go over the repo's, field by field: project, then repo, then
 * default. `neverSmall` is the repo's alone: no project setting lifts it.
 */
export function limitsOf(config: { small?: unknown; neverSmall?: unknown }, project?: ProjectSizeLimits | null): SizeLimits | { error: string } {
  const limits: SizeLimits = { ...DEFAULT_LIMITS, neverSmall: [...DEFAULT_NEVER_SMALL] };
  if (config.small !== undefined) {
    const small = config.small;
    if (small === null || typeof small !== 'object' || Array.isArray(small)) {
      return { error: `"small" is ${JSON.stringify(small)}: it should be { "files": 5, "lines": 200 }` };
    }
    for (const [key, value] of Object.entries(small as Record<string, unknown>)) {
      if (key !== 'files' && key !== 'lines') return { error: `"small" has "${key}": only "files" and "lines" are read` };
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
        return { error: `"small.${key}" is ${JSON.stringify(value)}: it should be a whole number above 0` };
      }
      limits[key] = value;
    }
  }
  if (config.neverSmall !== undefined) {
    const list = config.neverSmall;
    if (!Array.isArray(list) || list.some((p) => typeof p !== 'string' || p.trim() === '')) {
      return { error: `"neverSmall" is ${JSON.stringify(list)}: it should be a list of path patterns, such as ["db/*", "*.sql"]` };
    }
    limits.neverSmall = [...DEFAULT_NEVER_SMALL, ...(list as string[]).map((p) => p.trim())];
  }
  for (const key of PROJECT_LIMIT_FIELDS) {
    const v = project?.[key];
    if (v !== undefined) limits[key] = v;
  }
  return limits;
}

/** One changed file of a diff. Binary files have 0 lines. */
export interface FileChange {
  path: string;
  added: number;
  deleted: number;
}

/** `git diff --numstat --no-renames` output: `<added>\t<deleted>\t<path>` per line, `-\t-\t<path>` for a binary file. */
export function parseNumstat(text: string): FileChange[] {
  const out: FileChange[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!m) continue;
    out.push({ path: m[3] ?? '', added: m[1] === '-' ? 0 : Number(m[1]), deleted: m[2] === '-' ? 0 : Number(m[2]) });
  }
  return out;
}

/** One line of a plan's or brief's `## Files` list. `repo` is set for `<repo>:<path>`: a file in another repo. */
export interface FileEntry {
  path: string;
  repo: string | null;
  /** The `(~N lines)` estimate, when it gave one. */
  lines: number | null;
}

/**
 * A `## Files` section's entries (`- path`, `- repo:path`, each with an optional `(~N lines)`), or null when the text has
 * no such section. Backticks around a path are ignored; the section ends at the next heading.
 */
export function parseFileList(md: string): FileEntry[] | null {
  const lines = md.split(/\r?\n/);
  // The plan skill asks for "Files to change, and how" and, separately, a `## Files` list: the heading that is exactly
  // Files wins, and only with none does the first one that starts with it stand in.
  let start = lines.findIndex((l) => /^#{1,6}\s*files\s*:?\s*$/i.test(l.trim()));
  if (start < 0) start = lines.findIndex((l) => /^#{1,6}\s*files\b[^\n]*$/i.test(l.trim()));
  if (start < 0) return null;
  const entries: FileEntry[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line.trim())) break;
    const m = /^\s*[-*]\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    let text = m[1] ?? '';
    let estimate: number | null = null;
    const est = /\(\s*~?\s*(\d+)\s*lines?\s*\)/i.exec(text);
    if (est) {
      estimate = Number(est[1]);
      text = text.replace(est[0], '').trim();
    }
    text = text.replace(/`/g, '').replace(/(\s+[-–—]\s.*|:\s.*)$/, '').trim();
    if (text === '') continue;
    const r = /^([A-Za-z0-9_.@-]{2,}):(?![\\/])(.+)$/.exec(text);
    entries.push(r ? { path: (r[2] ?? '').trim(), repo: r[1] ?? null, lines: estimate } : { path: text, repo: null, lines: estimate });
  }
  return entries;
}

/** What a diff or a file list adds up to, against which the limits are held. */
export interface SizeMeasure {
  /** Files counted (lock and generated files left out). */
  files: number;
  /** Changed lines counted; for a file list, the sum of its estimates, or null when it gave none. */
  lines: number | null;
  /** The lines are a plan's estimates, not a diff's count. */
  estimated: boolean;
  /** The counted paths that are never small (a migration, a schema file, the repo's `neverSmall`). */
  neverSmall: string[];
  /** Files named in another repo (`<repo>:<path>`): a plan can say so, a diff can't see it. */
  otherRepos: string[];
}

export function measureDiff(changes: FileChange[], limits: SizeLimits): SizeMeasure {
  const counted = changes.filter((c) => !isExcluded(c.path));
  return {
    files: counted.length,
    lines: counted.reduce((n, c) => n + c.added + c.deleted, 0),
    estimated: false,
    neverSmall: neverSmallOf(counted.map((c) => c.path), limits),
    otherRepos: [],
  };
}

export function measureList(entries: FileEntry[], limits: SizeLimits): SizeMeasure {
  const mine = entries.filter((e) => e.repo === null && !isExcluded(e.path));
  const other = entries.filter((e) => e.repo !== null);
  const counted = [...mine, ...other.filter((e) => !isExcluded(e.path))];
  const estimates = counted.flatMap((e) => (e.lines === null ? [] : [e.lines]));
  return {
    files: counted.length,
    lines: estimates.length > 0 ? estimates.reduce((a, b) => a + b, 0) : null,
    estimated: true,
    neverSmall: neverSmallOf(counted.map((e) => e.path), limits),
    otherRepos: [...new Set(other.map((e) => `${e.repo}:${e.path}`))],
  };
}

function neverSmallOf(paths: string[], limits: SizeLimits): string[] {
  return paths.filter((p) => matchesWhen(limits.neverSmall, [p.replace(/\\/g, '/')]).run);
}

export type LimitKind = 'files' | 'lines' | 'neverSmall' | 'repos';

/** One limit a measure is past: which, by how much, and what it is about. */
export interface Breach {
  limit: LimitKind;
  /** The measure (files, lines, or how many paths). */
  measure: number;
  /** The limit it is past; null for never-small paths, which have none, and for a repos breach saved before the repos limit. */
  max: number | null;
  /** The paths behind a never-small or other-repo breach. */
  paths: string[];
}

/** How many repos a measure touches: the job's own, plus each other repo a plan names. */
export function reposTouched(measure: SizeMeasure): number {
  return 1 + new Set(measure.otherRepos.map((p) => p.split(':')[0])).size;
}

/**
 * The limits the measure is past, except those Nick carried on past (`lifted`: by kind). A null limit is no limit; the
 * never-small paths breach whatever the other limits say. A repos breach's `measure` is the repo count, its `max` the limit.
 */
export function breachesOf(measure: SizeMeasure, limits: SizeLimits, lifted: readonly LimitKind[] = []): Breach[] {
  const out: Breach[] = [];
  if (limits.files !== null && measure.files > limits.files) out.push({ limit: 'files', measure: measure.files, max: limits.files, paths: [] });
  if (limits.lines !== null && measure.lines !== null && measure.lines > limits.lines) {
    out.push({ limit: 'lines', measure: measure.lines, max: limits.lines, paths: [] });
  }
  if (measure.neverSmall.length > 0) out.push({ limit: 'neverSmall', measure: measure.neverSmall.length, max: null, paths: measure.neverSmall });
  if (limits.repos !== null && reposTouched(measure) > limits.repos) {
    out.push({ limit: 'repos', measure: reposTouched(measure), max: limits.repos, paths: measure.otherRepos });
  }
  return out.filter((b) => !lifted.includes(b.limit));
}

/**
 * How far past what the engineer saw on the card a fix may take the diff before it asks again (Nick's call, 17 Dec 2026:
 * 1.5, so 50% over): a justified fix is small beside the change, and a diff that has grown well past what he carried on
 * past needs his eye again.
 */
export const GROWTH_MARGIN = 1.5;

/** The most a files or lines measure may reach after a fix, once the engineer carried on past `seen`. */
export function ceilingOf(seen: number): number {
  return Math.ceil(seen * GROWTH_MARGIN);
}

const SHOWN_PATHS = 3;

function pathsLine(paths: string[]): string {
  const shown = paths.slice(0, SHOWN_PATHS).join(', ');
  return paths.length > SHOWN_PATHS ? `${shown} and ${paths.length - SHOWN_PATHS} more` : shown;
}

/** One breach in words: "9 files (limit 5)", "touches a migration or schema file: db/0042.sql". */
export function breachLine(b: Breach, estimated = false): string {
  switch (b.limit) {
    case 'files':
      return `${b.measure} files (limit ${b.max ?? '?'})`;
    case 'lines':
      return `${b.measure} ${estimated ? 'estimated ' : ''}changed lines (limit ${b.max ?? '?'})`;
    case 'neverSmall':
      return `touches a migration or schema file: ${pathsLine(b.paths)}`;
    case 'repos':
      // The old wording stays for a limit of 1 (the default) and for a breach saved before the repos limit.
      return b.max === null || b.max === 1 ? `touches more than one repo: ${pathsLine(b.paths)}` : `touches ${b.measure} repos (limit ${b.max}): ${pathsLine(b.paths)}`;
  }
}

/** Every breach, in one line, for a card or a hand-off's limit. */
export function breachesLine(breaches: Breach[], estimated = false): string {
  return breaches.map((b) => breachLine(b, estimated)).join('; ');
}

/**
 * Why a job is too big, in one line: the breaches' words when a limit measured it, else the agent's own reason
 * ("the agent judged it too big: touches the billing schema"). The one place for these words.
 */
export function sizeWhyLine(breaches: Breach[], estimated: boolean, reason?: { limit: string } | null): string {
  if (breaches.length > 0 || !reason) return breachesLine(breaches, estimated);
  return `the agent judged it too big: ${reason.limit}`;
}

/** The measure in a line, for the plan card: "3 files (limit 5) · 120 lines estimated (limit 200)". */
export function measureLine(measure: SizeMeasure, limits: { files: number | null; lines: number | null }): string {
  const limitOf = (n: number | null): string => (n === null ? 'no limit' : `limit ${n}`);
  const parts = [`${measure.files} file${measure.files === 1 ? '' : 's'} (${limitOf(limits.files)})`];
  if (measure.lines !== null) parts.push(`${measure.lines} lines${measure.estimated ? ' estimated' : ''} (${limitOf(limits.lines)})`);
  return parts.join(' · ');
}

/** The limits in one line, for understand's context: "files 5, lines 200, repos 1" ("no limit" for a null). */
export function limitsLine(limits: { files: number | null; lines: number | null; repos: number | null }): string {
  const one = (name: string, n: number | null): string => (n === null ? `${name}: no limit` : `${name}: ${n}`);
  return `The size limits for this job (the app measures against these, not the defaults): ${one('files', limits.files)}; ${one('lines', limits.lines)}; ${one('repos', limits.repos)}.`;
}
