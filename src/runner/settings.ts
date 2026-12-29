// ARIADNE's own small settings, in <data>/settings.json: `{ "pauseAfterMinutes": 30 }`. Never in models.json, whose
// parser wants one row per step. Read fresh each time; a key this file doesn't know is kept when it saves.

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { type Budget, parseBudget } from '../core/budget.js';
import { addressOf } from '../core/novasync.js';
import { DEFAULT_SLOTS, MAX_SLOTS } from '../core/scheduler.js';
import { PAUSE_DEFAULT_MIN, pauseCheck, pauseOf } from '../core/pause.js';
import { type ProjectSizeLimits, parseProjectLimits } from '../core/size.js';

export const SETTINGS_FILE = 'settings.json';
const KEY = 'pauseAfterMinutes';
const GOALS_KEY = 'goalsDir';
const BUDGET_KEY = 'budget';
const SIZE_KEY = 'sizeLimits';
const THEME_KEY = 'theme';
const NOVA_KEY = 'novaAddress';
const SLOTS_KEY = 'slots';

export function settingsPath(dataDir: string): string {
  return join(dataDir, SETTINGS_FILE);
}

/** The pause in minutes: the default with no file or key, clamped (with a note) when out of range. Never throws. */
export function readPauseSettings(dataDir: string): { minutes: number; note: string | null } {
  const file = settingsPath(dataDir);
  if (!existsSync(file)) return { minutes: PAUSE_DEFAULT_MIN, note: null };
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { minutes: PAUSE_DEFAULT_MIN, note: `settings.json isn't an object: using ${PAUSE_DEFAULT_MIN}` };
    }
    return pauseOf((raw as Record<string, unknown>)[KEY]);
  } catch (err) {
    return { minutes: PAUSE_DEFAULT_MIN, note: `settings.json doesn't read (${err instanceof Error ? err.message : String(err)}): using ${PAUSE_DEFAULT_MIN}` };
  }
}

/**
 * The `goalsDir` setting: the folder the goal notes are in (an absolute path, e.g. a Goals folder in the vault). Null
 * when it isn't set; a value that isn't an absolute path is ignored with a note. `saveGoalsDir` saves it.
 */
export function readGoalsDirSetting(dataDir: string): { dir: string | null; note: string | null } {
  try {
    const raw = JSON.parse(readFileSync(settingsPath(dataDir), 'utf8')) as unknown;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { dir: null, note: null };
    const value = (raw as Record<string, unknown>)[GOALS_KEY];
    if (value === undefined) return { dir: null, note: null };
    if (typeof value === 'string' && isAbsolute(value.trim())) return { dir: value.trim(), note: null };
    return { dir: null, note: `settings.json's ${GOALS_KEY} must be an absolute folder path: using the default` };
  } catch {
    return { dir: null, note: null }; // no file, or one that doesn't read: the pause reader says so
  }
}

/** Writes settings.json with `key` set (or removed, for `undefined`): other keys kept, a bad file replaced, through a temporary file and a rename. */
function writeSetting(dataDir: string, key: string, value: unknown): void {
  let existing: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(readFileSync(settingsPath(dataDir), 'utf8')) as unknown;
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) existing = raw as Record<string, unknown>;
  } catch {
    // No file, or one that doesn't read: it is written fresh.
  }
  const next = { ...existing };
  if (value === undefined) delete next[key];
  else next[key] = value;
  mkdirSync(dataDir, { recursive: true });
  const tmp = join(dataDir, `.${SETTINGS_FILE}.${randomBytes(4).toString('hex')}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  try {
    renameSync(tmp, settingsPath(dataDir));
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Saves the pause. Returns why not (nothing written) or null. Other keys in the file are kept; a bad file is replaced. */
export function savePauseMinutes(dataDir: string, minutes: unknown): string | null {
  const why = pauseCheck(minutes);
  if (why !== null) return why;
  writeSetting(dataDir, KEY, minutes);
  return null;
}

/**
 * Saves the goals folder (the Goals screen's field). Empty means the default (`<data>/goals`): the key is removed.
 * Otherwise an absolute path to a folder that exists. Returns a one-line why not (nothing written) or null. It only
 * checks the folder: it never creates, reads or writes anything in it.
 */
export function saveGoalsDir(dataDir: string, value: unknown): string | null {
  if (typeof value !== 'string') return 'not a folder path';
  const path = value.trim();
  if (path === '') {
    writeSetting(dataDir, GOALS_KEY, undefined);
    return null;
  }
  if (!isAbsolute(path)) return 'not an absolute path';
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return 'no such folder';
  }
  if (!stat.isDirectory()) return "that's a file, not a folder";
  writeSetting(dataDir, GOALS_KEY, path);
  return null;
}

/**
 * How many sessions may run at once: `slots` in settings.json, a whole number from 1 to MAX_SLOTS, read fresh at each
 * scheduling pass so a change applies without a restart. No file, no key or any other value is the default. Never throws.
 */
export function slotsSetting(dataDir: string): number {
  try {
    const raw = JSON.parse(readFileSync(settingsPath(dataDir), 'utf8')) as unknown;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return DEFAULT_SLOTS;
    const value = (raw as Record<string, unknown>)[SLOTS_KEY];
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_SLOTS ? value : DEFAULT_SLOTS;
  } catch {
    return DEFAULT_SLOTS;
  }
}

/** The runner's `approvalTimeoutMs` for the desktop app: the saved pause, read fresh at each card and each step. */
export function pauseTimeoutMs(dataDir: string): number {
  return readPauseSettings(dataDir).minutes * 60_000;
}

/**
 * The global budget limits Options saves (`budget` in settings.json, src/core/budget.ts): null when none is set; a value
 * that isn't a valid budget is ignored with a note (never half-applied). Never throws.
 */
export function readBudgetSettings(dataDir: string): { budget: Budget | null; note: string | null } {
  try {
    const raw = JSON.parse(readFileSync(settingsPath(dataDir), 'utf8')) as unknown;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { budget: null, note: null };
    const value = (raw as Record<string, unknown>)[BUDGET_KEY];
    if (value === undefined) return { budget: null, note: null };
    const parsed = parseBudget(value, 'settings.json');
    return 'error' in parsed ? { budget: null, note: `${parsed.error}: no limit from it` } : { budget: parsed.budget, note: null };
  } catch {
    return { budget: null, note: null }; // no file, or one that doesn't read: the pause reader says so
  }
}

/**
 * Saves the global budget. `null` (Reset) removes the key. Otherwise the value is checked first (`parseBudget`: a limit is
 * a number above 0, retries a whole one) and the one-line why not returned with nothing written. Other keys are kept.
 */
export function saveBudgetSettings(dataDir: string, value: unknown): string | null {
  if (value === null || (typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === 0)) {
    writeSetting(dataDir, BUDGET_KEY, undefined);
    return null;
  }
  const parsed = parseBudget(value, 'the budget');
  if ('error' in parsed) return parsed.error;
  writeSetting(dataDir, BUDGET_KEY, parsed.budget);
  return null;
}

/**
 * The per-project size limits Options saves (`sizeLimits` in settings.json: `{ "<project>": { files, lines, repos } }`, a
 * field missing inherits, null is no limit). Never throws: no file, no key or a file that doesn't read is no limits; an entry
 * that isn't valid is dropped whole with a note naming the project (never half-applied), and the others still apply.
 */
export function readSizeLimits(dataDir: string): { limits: Record<string, ProjectSizeLimits>; notes: string[] } {
  const none = { limits: {}, notes: [] };
  try {
    const raw = JSON.parse(readFileSync(settingsPath(dataDir), 'utf8')) as unknown;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return none;
    const value = (raw as Record<string, unknown>)[SIZE_KEY];
    if (value === undefined) return none;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return { limits: {}, notes: [`settings.json's ${SIZE_KEY} should be a list of projects: no project limits from it`] };
    }
    const limits: Record<string, ProjectSizeLimits> = {};
    const notes: string[] = [];
    for (const [project, entry] of Object.entries(value as Record<string, unknown>)) {
      const parsed = parseProjectLimits(entry);
      if ('error' in parsed) notes.push(`${project}: ${parsed.error}: its size limits are ignored`);
      else limits[project] = parsed.limits;
    }
    return { limits, notes };
  } catch {
    return none; // no file, or one that doesn't read: the pause reader says so
  }
}

/** A project's own size limits, its name matched without regard to case; null when it has none. Read fresh, never throws. */
export function projectSizeLimits(dataDir: string, project: string): ProjectSizeLimits | null {
  const wanted = project.trim().toLowerCase();
  const found = Object.entries(readSizeLimits(dataDir).limits).find(([name]) => name.trim().toLowerCase() === wanted);
  return found ? found[1] : null;
}

/**
 * Saves the per-project size limits (Options' Size limits). Every entry is checked first: a field is a whole number above 0
 * or null, and the one-line why not (naming the project) comes back with nothing written. A project with nothing set is
 * left out, and an empty map removes the key. Other keys are kept. It writes exactly the map it is given.
 */
export function saveSizeLimits(dataDir: string, value: unknown): string | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'not a list of projects';
  const out: Record<string, ProjectSizeLimits> = {};
  for (const [project, entry] of Object.entries(value as Record<string, unknown>)) {
    const parsed = parseProjectLimits(entry);
    if ('error' in parsed) return `${project}: ${parsed.error}`;
    if (Object.values(parsed.limits).some((v) => v !== undefined)) out[project] = parsed.limits;
  }
  writeSetting(dataDir, SIZE_KEY, Object.keys(out).length === 0 ? undefined : out);
  return null;
}

/**
 * The NOVA address (`novaAddress` in settings.json): the origin to report jobs to, or null, which is sync off. A value that
 * isn't a valid address (edited by hand) is off too, never guessed at. Read fresh each time; never throws.
 */
export function readNovaAddress(dataDir: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(settingsPath(dataDir), 'utf8')) as unknown;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const value = (raw as Record<string, unknown>)[NOVA_KEY];
    if (typeof value !== 'string') return null;
    const parsed = addressOf(value);
    return 'address' in parsed ? parsed.address : null;
  } catch {
    return null;
  }
}

/**
 * Saves the NOVA address (its origin). Blank removes it: sync is off. Anything else must be https, or http on localhost or
 * 127.0.0.1; the one-line why not comes back with nothing written. Other keys are kept.
 */
export function saveNovaAddress(dataDir: string, value: unknown): string | null {
  if (typeof value !== 'string') return 'not a web address';
  const parsed = addressOf(value);
  if ('error' in parsed) return parsed.error;
  writeSetting(dataDir, NOVA_KEY, 'address' in parsed ? parsed.address : undefined);
  return null;
}

/** The window's theme choices: `system` follows the Windows app theme. Electron's `nativeTheme.themeSource` takes exactly these. */
export const THEMES = ['light', 'dark', 'system'] as const;
export type Theme = (typeof THEMES)[number];

export function isTheme(value: unknown): value is Theme {
  return typeof value === 'string' && (THEMES as readonly string[]).includes(value);
}

/** The saved theme (`theme` in settings.json): `system` for no file, a file that doesn't read, no key or any other value. Never throws. */
export function readThemeSetting(dataDir: string): Theme {
  try {
    const raw = JSON.parse(readFileSync(settingsPath(dataDir), 'utf8')) as unknown;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'system';
    const value = (raw as Record<string, unknown>)[THEME_KEY];
    return isTheme(value) ? value : 'system';
  } catch {
    return 'system';
  }
}

/** Saves the theme. Returns a one-line why not (nothing written) for anything but light, dark or system, else null. Other keys are kept. */
export function saveThemeSetting(dataDir: string, value: unknown): string | null {
  if (!isTheme(value)) return 'not a theme: use light, dark or system';
  writeSetting(dataDir, THEME_KEY, value);
  return null;
}
