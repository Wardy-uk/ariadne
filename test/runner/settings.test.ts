import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readBudgetSettings, readGoalsDirSetting, readThemeSetting, saveThemeSetting, pauseTimeoutMs, readPauseSettings, savePauseMinutes, settingsPath } from '../../src/runner/settings.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ariadne-settings-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const write = (text: string): void => writeFileSync(settingsPath(dir), text);

describe('settings.json: the pause', () => {
  it('is 30 with no file, and with no key', () => {
    expect(readPauseSettings(dir)).toEqual({ minutes: 30, note: null });
    write('{}');
    expect(readPauseSettings(dir)).toEqual({ minutes: 30, note: null });
    write(JSON.stringify({ other: 1 }));
    expect(readPauseSettings(dir)).toEqual({ minutes: 30, note: null });
  });

  it('reads a value in range', () => {
    write(JSON.stringify({ pauseAfterMinutes: 45 }));
    expect(readPauseSettings(dir)).toEqual({ minutes: 45, note: null });
    expect(pauseTimeoutMs(dir)).toBe(45 * 60_000);
  });

  it('clamps a hand-edited value, with a note', () => {
    write(JSON.stringify({ pauseAfterMinutes: 3 }));
    expect(readPauseSettings(dir)).toEqual({ minutes: 5, note: expect.stringContaining('said 3') });
    write(JSON.stringify({ pauseAfterMinutes: 500 }));
    expect(readPauseSettings(dir)).toMatchObject({ minutes: 120, note: expect.stringContaining('500') });
    expect(pauseTimeoutMs(dir)).toBe(120 * 60_000);
  });

  it('gives 30 for a non-number, and 30 with a note for a file that does not read', () => {
    write(JSON.stringify({ pauseAfterMinutes: 'soon' }));
    expect(readPauseSettings(dir)).toEqual({ minutes: 30, note: null });
    write('{ not json');
    expect(readPauseSettings(dir)).toEqual({ minutes: 30, note: expect.stringContaining("doesn't read") });
    write('[1,2]');
    expect(readPauseSettings(dir)).toMatchObject({ minutes: 30, note: expect.any(String) });
    expect(pauseTimeoutMs(dir)).toBe(30 * 60_000);
  });

  it('writes nothing for a refused value', () => {
    for (const n of [4, 121, 0, -1, 2.5, Number.NaN, '30']) expect(savePauseMinutes(dir, n), String(n)).toContain('5 to 120');
    expect(existsSync(settingsPath(dir))).toBe(false);
    write(JSON.stringify({ pauseAfterMinutes: 40 }));
    expect(savePauseMinutes(dir, 4)).not.toBeNull();
    expect(readPauseSettings(dir).minutes).toBe(40);
  });

  it('saves a good value, keeps the other keys, and leaves no temporary file', () => {
    write(JSON.stringify({ other: { a: 1 }, pauseAfterMinutes: 40 }));
    expect(savePauseMinutes(dir, 60)).toBeNull();
    expect(JSON.parse(readFileSync(settingsPath(dir), 'utf8'))).toEqual({ other: { a: 1 }, pauseAfterMinutes: 60 });
    expect(readPauseSettings(dir).minutes).toBe(60);
    expect(readdirSync(dir)).toEqual(['settings.json']);
  });

  it('makes the file when there is none, and replaces one that does not read', () => {
    expect(savePauseMinutes(dir, 5)).toBeNull();
    expect(readPauseSettings(dir).minutes).toBe(5);
    write('garbage');
    expect(savePauseMinutes(dir, 120)).toBeNull();
    expect(JSON.parse(readFileSync(settingsPath(dir), 'utf8'))).toEqual({ pauseAfterMinutes: 120 });
  });
});

describe('settings.json: the theme', () => {
  it('reads system for no file, bad JSON, a non-object, no key, and any value but light, dark or system', () => {
    expect(readThemeSetting(dir)).toBe('system');
    for (const text of ['garbage', '[]', 'null', '3', '{}', '{"theme":"Dark"}', '{"theme":3}', '{"theme":null}', '{"theme":""}']) {
      write(text);
      expect(readThemeSetting(dir), text).toBe('system');
    }
  });

  it('reads light, dark and system when the key holds exactly that', () => {
    for (const theme of ['light', 'dark', 'system']) {
      write(JSON.stringify({ theme }));
      expect(readThemeSetting(dir)).toBe(theme);
    }
  });

  it('saves each of the three and reads it back', () => {
    for (const theme of ['light', 'dark', 'system']) {
      expect(saveThemeSetting(dir, theme)).toBeNull();
      expect(JSON.parse(readFileSync(settingsPath(dir), 'utf8'))).toEqual({ theme });
      expect(readThemeSetting(dir)).toBe(theme);
    }
  });

  it('refuses anything else in one line and leaves the file as it was, or absent', () => {
    for (const bad of ['blue', '', undefined, 3, null, 'Dark']) {
      const why = saveThemeSetting(dir, bad);
      expect(why, String(bad)).toEqual(expect.any(String));
      expect(why).not.toContain('\n');
      expect(existsSync(settingsPath(dir))).toBe(false);
    }
    const text = '{\n  "pauseAfterMinutes": 45,\n  "theme": "dark"\n}\n';
    write(text);
    for (const bad of ['blue', '', undefined, 3]) expect(saveThemeSetting(dir, bad)).toEqual(expect.any(String));
    expect(readFileSync(settingsPath(dir), 'utf8')).toBe(text);
  });

  it('keeps the other keys when it saves', () => {
    const budget = { cost: 12, retries: 3 };
    write(JSON.stringify({ pauseAfterMinutes: 45, goalsDir: dir, budget }));
    const before = { pause: readPauseSettings(dir), goals: readGoalsDirSetting(dir), budget: readBudgetSettings(dir) };
    expect(saveThemeSetting(dir, 'dark')).toBeNull();
    expect({ pause: readPauseSettings(dir), goals: readGoalsDirSetting(dir), budget: readBudgetSettings(dir) }).toEqual(before);
    expect(before.pause.minutes).toBe(45);
    expect(before.goals.dir).toBe(dir);
    expect(before.budget.budget).toMatchObject(budget);
    expect(JSON.parse(readFileSync(settingsPath(dir), 'utf8'))).toEqual({ pauseAfterMinutes: 45, goalsDir: dir, budget, theme: 'dark' });
  });
});
