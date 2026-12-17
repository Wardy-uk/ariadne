import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { confirmGoal, rankGoals } from '../../src/runner/goals.js';

let goals: string;
const OLD = new Date('2020-01-01T00:00:00Z');

beforeEach(() => {
  goals = mkdtempSync(join(tmpdir(), 'work-loop-goals-same-'));
});
afterEach(() => rmSync(goals, { recursive: true, force: true }));

describe('re-ranking to the same order writes nothing (check 13)', () => {
  it('an index written with an inline list, `order: [c, a]` as in check 2, is left alone when the order is the same', () => {
    const file = join(goals, '_index.md');
    const text = '---\norder: [c, a]\nconfirmed: [a]\n---\n';
    writeFileSync(file, text);
    utimesSync(file, OLD, OLD);
    const before = statSync(file).mtimeMs;
    writeFileSync(join(goals, 'a.md'), '---\nname: A\ntargets: [p/1]\n---\n');
    expect(rankGoals(goals, ['c', 'a'])).toBeNull();
    expect(confirmGoal(goals, 'a')).toBeNull();
    expect(readFileSync(file, 'utf8')).toBe(text);
    expect(statSync(file).mtimeMs).toBe(before);
  });
});
