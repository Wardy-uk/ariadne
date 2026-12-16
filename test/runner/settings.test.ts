import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pauseTimeoutMs, readPauseSettings, savePauseMinutes, settingsPath } from '../../src/runner/settings.js';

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
