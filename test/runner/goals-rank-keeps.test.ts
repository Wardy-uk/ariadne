import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { goalRowsOf, rankCall } from '../../src/app/goals.js';
import { goalsOf } from '../../src/core/goals.js';
import { rankGoals, readGoals } from '../../src/runner/goals.js';

let dir: string;
let goals: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-goals-keep-'));
  goals = join(dir, 'goals');
  mkdirSync(goals);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const note = (name: string, ...targets: string[]): string => `---\nname: ${name}\ndone-when: ${name} is done\ntargets:\n${targets.map((t) => `  - ${t}`).join('\n')}\n---\nBody.\n`;

describe('a drag on the Goals screen keeps the rank of a goal the screen cannot show', () => {
  it('a goal whose note does not read right now (mid-edit) keeps its place in order: after a drag', async () => {
    writeFileSync(join(goals, 'a.md'), note('A', 'p/1'));
    writeFileSync(join(goals, 'b.md'), note('B', 'p/2'));
    // c is ranked best, but its note is mid-edit (no targets yet): it is an error line, not a row.
    writeFileSync(join(goals, 'c.md'), '---\nname: C\n---\n');
    writeFileSync(join(goals, '_index.md'), '---\norder:\n  - c\n  - b\n  - a\n---\n');

    const read = readGoals(goals);
    expect(read.errors.length).toBe(1);
    // The ids the window has: the rows, as main.ts builds them.
    const ids = goalRowsOf(goalsOf(read, [], [], new Set())).map((r) => r.id);
    expect(ids).toEqual(['b', 'a']);

    // Drop A on B, as the screen does.
    const api = { goalsRank: async (next: string[]) => rankGoals(goals, next) };
    expect(await rankCall(api, ids, 1, 0)).toBeNull();

    // Nick ranked c first; dragging A above B must not throw that away, nor move it.
    expect(readGoals(goals).index.order).toEqual(['c', 'a', 'b']);
  });
});
