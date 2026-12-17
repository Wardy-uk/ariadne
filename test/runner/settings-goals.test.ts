import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { goalsDirOf, readGoals } from '../../src/runner/goals.js';
import { readGoalsDirSetting, readPauseSettings, saveGoalsDir, savePauseMinutes, settingsPath } from '../../src/runner/settings.js';

let dir: string;
let vault: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-goalsdir-'));
  vault = join(dir, 'vault', 'Goals');
  mkdirSync(vault, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const settingsText = (): string => readFileSync(settingsPath(dir), 'utf8');
/** Every file under a folder with its bytes and modified time, to show a save left it alone. */
function listing(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => `${join(e.parentPath, e.name)}:${statSync(join(e.parentPath, e.name)).mtimeMs}:${readFileSync(join(e.parentPath, e.name), 'utf8')}`)
    .sort();
}

describe('saveGoalsDir (check 7)', () => {
  it('saves an existing absolute folder, keeps the other keys, and the goals are then read from it', () => {
    expect(savePauseMinutes(dir, 45)).toBeNull();
    writeFileSync(join(vault, 'a.md'), '---\nname: A\ntargets: [p/1]\n---\n');
    expect(saveGoalsDir(dir, vault)).toBeNull();
    expect(JSON.parse(settingsText())).toEqual({ pauseAfterMinutes: 45, goalsDir: vault });
    expect(readGoalsDirSetting(dir)).toEqual({ dir: vault, note: null });
    expect(goalsDirOf(dir)).toEqual({ dir: vault, note: null });
    expect(readGoals(goalsDirOf(dir).dir).goals.map((g) => g.id)).toEqual(['a']);
    expect(readPauseSettings(dir).minutes).toBe(45);
  });

  it('trims the value', () => {
    expect(saveGoalsDir(dir, `  ${vault}  `)).toBeNull();
    expect(readGoalsDirSetting(dir).dir).toBe(vault);
  });

  it('refuses a relative path, a missing folder, a file and a non-text value in one line, and leaves settings.json byte for byte', () => {
    expect(saveGoalsDir(dir, vault)).toBeNull();
    const before = settingsText();
    const file = join(dir, 'notes.txt');
    writeFileSync(file, 'x');
    const cases: [unknown, string][] = [
      ['Goals', 'not an absolute path'],
      ['./Goals', 'not an absolute path'],
      [join(dir, 'nowhere'), 'no such folder'],
      [file, "that's a file, not a folder"],
      [7, 'not a folder path'],
      [null, 'not a folder path'],
    ];
    for (const [value, why] of cases) {
      expect(saveGoalsDir(dir, value), String(value)).toBe(why);
      expect(settingsText(), String(value)).toBe(before);
    }
  });

  it('refuses without making a settings file when there was none', () => {
    expect(saveGoalsDir(dir, 'Goals')).toBe('not an absolute path');
    expect(existsSync(settingsPath(dir))).toBe(false);
  });

  it('an empty value removes the key, so the default <data>/goals is used again; other keys stay', () => {
    expect(savePauseMinutes(dir, 20)).toBeNull();
    expect(saveGoalsDir(dir, vault)).toBeNull();
    expect(saveGoalsDir(dir, '   ')).toBeNull();
    expect(JSON.parse(settingsText())).toEqual({ pauseAfterMinutes: 20 });
    expect(goalsDirOf(dir)).toEqual({ dir: join(dir, 'goals'), note: null });
  });

  it('replaces a settings file that does not read, as the pause save does', () => {
    writeFileSync(settingsPath(dir), '{ not json');
    expect(saveGoalsDir(dir, vault)).toBeNull();
    expect(JSON.parse(settingsText())).toEqual({ goalsDir: vault });
  });

  it('never creates, reads into or writes the goals folder, whether it saves or refuses; leaves no temporary file', () => {
    writeFileSync(join(vault, 'a.md'), '---\nname: A\ntargets: [p/1]\n---\n');
    writeFileSync(join(vault, '_index.md'), '---\norder: [a]\n---\n');
    const before = listing(vault);
    expect(saveGoalsDir(dir, vault)).toBeNull();
    expect(saveGoalsDir(dir, join(vault, 'a.md'))).toMatch(/not a folder/);
    expect(saveGoalsDir(dir, '')).toBeNull();
    expect(listing(vault)).toEqual(before);
    // A folder that doesn't exist is refused, not made.
    const missing = join(dir, 'new-goals');
    expect(saveGoalsDir(dir, missing)).toBe('no such folder');
    expect(existsSync(missing)).toBe(false);
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});
