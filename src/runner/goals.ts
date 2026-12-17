// Goals' only I/O (rules in src/core/goals.ts): the notes are read from the goals folder, and ARIADNE writes exactly one
// file there, `_index.md`, changing only its `order:` or `confirmed:` list. A goal's own note is never written, and
// nothing here goes outside the folder or touches the vault's version control: what is saved in the folder is for
// its owner to keep. Read fresh each time; none of it throws.

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type GoalsRead, INDEX_FILE, parseGoalNote, parseIndex, withList } from '../core/goals.js';
import { readGoalsDirSetting } from './settings.js';

/** The goals folder: `goalsDir` from settings.json, else `<data>/goals`. `note` says a setting was ignored. */
export function goalsDirOf(dataDir: string): { dir: string; note: string | null } {
  const set = readGoalsDirSetting(dataDir);
  return { dir: set.dir ?? join(dataDir, 'goals'), note: set.note };
}

/** Every goal note (`*.md` but the index) and the index. A missing folder is no goals; a note that doesn't read is an error line. */
export function readGoals(dir: string): GoalsRead {
  const read: GoalsRead = { goals: [], errors: [], index: { order: [], confirmed: [] } };
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => /\.md$/i.test(n) && !n.startsWith('.')).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') read.errors.push(`${dir}: can't read the goals folder (${(err as Error).message})`);
    return read;
  }
  for (const name of names) {
    try {
      const text = readFileSync(join(dir, name), 'utf8');
      if (name.toLowerCase() === INDEX_FILE) {
        read.index = parseIndex(text);
        continue;
      }
      const parsed = parseGoalNote(name, text);
      if ('error' in parsed) read.errors.push(parsed.error);
      else read.goals.push(parsed.goal);
    } catch (err) {
      read.errors.push(`${name}: can't read it (${(err as Error).message})`);
    }
  }
  return read;
}

/** A goal id is a note's file name: one plain name, no separator, no `..`, not hidden. */
const plainId = (id: unknown): id is string =>
  typeof id === 'string' && id.trim() === id && id !== '' && !id.startsWith('.') && !/[\\/:*?"<>|\r\n]/.test(id);

/** Rewrites the index's `key` list. Returns why not, or null. Nothing is written when the list wouldn't change. */
function saveList(dir: string, key: 'order' | 'confirmed', ids: string[]): string | null {
  const file = join(dir, INDEX_FILE);
  try {
    const exists = existsSync(file);
    const old = exists ? readFileSync(file, 'utf8') : '';
    // Compare the parsed lists, not the text: an inline `order: [c, a]` is the same order as the block list withList writes.
    const have = parseIndex(old)[key];
    if (have.length === ids.length && have.every((id, i) => id === ids[i])) return null;
    const next = withList(old, key, ids);
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `.${INDEX_FILE}.${randomBytes(4).toString('hex')}.tmp`);
    writeFileSync(tmp, next);
    try {
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
    return null;
  } catch (err) {
    return `can't write ${INDEX_FILE}: ${(err as Error).message}`;
  }
}

/**
 * Re-ranks: `ids` are the goals the caller could see, best first. Changes only `order:` in the index. An id already in
 * `order:` that `ids` leaves out (a note that doesn't read right now, or isn't synced yet) keeps its place, so a drag
 * moves only what was dragged. Returns why not, or null.
 */
export function rankGoals(dir: string, ids: string[]): string | null {
  const bad = ids.find((id) => !plainId(id));
  if (bad !== undefined) return `"${String(bad)}" isn't a goal id`;
  const next = [...new Set(ids)];
  let text = '';
  try {
    text = readFileSync(join(dir, INDEX_FILE), 'utf8');
  } catch {
    // No index yet: nothing to keep.
  }
  const shown = new Set(next);
  parseIndex(text).order.forEach((id, at) => {
    if (!shown.has(id)) next.splice(Math.min(at, next.length), 0, id);
  });
  return saveList(dir, 'order', next);
}

/** Nick's "this goal is achieved": adds it to `confirmed:` in the index, only for a goal that has a note. Returns why not, or null. */
export function confirmGoal(dir: string, id: string): string | null {
  if (!plainId(id)) return `"${String(id)}" isn't a goal id`;
  if (!existsSync(join(dir, `${id}.md`))) return `there is no goal note ${id}.md`;
  let text = '';
  try {
    text = readFileSync(join(dir, INDEX_FILE), 'utf8');
  } catch {
    // No index yet: it is made.
  }
  const { confirmed } = parseIndex(text);
  return confirmed.includes(id) ? null : saveList(dir, 'confirmed', [...confirmed, id]);
}
