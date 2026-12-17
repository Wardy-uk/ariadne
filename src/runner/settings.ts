// ARIADNE's own small settings, in <data>/settings.json: `{ "pauseAfterMinutes": 30 }`. Never in models.json, whose
// parser wants one row per step. Read fresh each time; a key this file doesn't know is kept when it saves.

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { PAUSE_DEFAULT_MIN, pauseCheck, pauseOf } from '../core/pause.js';

export const SETTINGS_FILE = 'settings.json';
const KEY = 'pauseAfterMinutes';
const GOALS_KEY = 'goalsDir';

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

/** The runner's `approvalTimeoutMs` for the desktop app: the saved pause, read fresh at each card and each step. */
export function pauseTimeoutMs(dataDir: string): number {
  return readPauseSettings(dataDir).minutes * 60_000;
}
