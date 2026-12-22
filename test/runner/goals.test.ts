import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { confirmCall, rankCall } from '../../src/app/goals.js';
import { control } from '../../src/control.js';
import { createJob } from '../../src/core/job.js';
import { goalsDirOf, confirmGoal, rankGoals, readGoals } from '../../src/runner/goals.js';
import { Projects } from '../../src/runner/projects.js';
import type { Runner } from '../../src/runner/runner.js';
import { readGoalsDirSetting, savePauseMinutes } from '../../src/runner/settings.js';
import { Store } from '../../src/store/store.js';

let dir: string;
let goals: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-goals-'));
  goals = join(dir, 'goals');
  mkdirSync(goals);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const note = (name: string, ...targets: string[]): string => `---\nname: ${name}\ndone-when: ${name} is done\ntargets:\n${targets.map((t) => `  - ${t}`).join('\n')}\n---\nBody.\n`;
const INDEX = '---\ntitle: Goals index\norder:\n  - a\n  - b\nconfirmed: []\nkeep: me\n---\n\nFree text, kept.\n';
const OLD = new Date('2020-01-01T00:00:00Z');
const AT = '2026-12-17T10:00:00.000Z';

/** Writes a file and sets its modified time into the past, so a later write shows. */
function put(file: string, text: string): void {
  writeFileSync(file, text);
  utimesSync(file, OLD, OLD);
}

/** Every file under a folder: its bytes and modified time. */
function snapshot(root: string, skip: (name: string) => boolean = () => false): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (folder: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (skip(entry.name)) continue;
      if (entry.isDirectory()) walk(path);
      else out[path.slice(root.length)] = `${statSync(path).mtimeMs}:${readFileSync(path, 'utf8')}`;
    }
  };
  walk(root);
  return out;
}

describe('reading the goals folder', () => {
  it('a missing folder is no goals and no error; the index is not a goal', () => {
    expect(readGoals(join(dir, 'nowhere'))).toEqual({ goals: [], errors: [], index: { order: [], confirmed: [] } });
    put(join(goals, 'a.md'), note('A', 'p/1'));
    put(join(goals, '_index.md'), INDEX);
    const read = readGoals(goals);
    expect(read.goals.map((g) => g.id)).toEqual(['a']);
    expect(read.index.order).toEqual(['a', 'b']);
  });

  it('a note that does not read is an error naming it, and the other goals still load', () => {
    put(join(goals, 'a.md'), note('A', 'p/1'));
    put(join(goals, 'bad.md'), '---\nname: Bad\n---\n');
    put(join(goals, 'notes.txt'), 'ignored');
    const read = readGoals(goals);
    expect(read.goals.map((g) => g.id)).toEqual(['a']);
    expect(read.errors).toEqual(['bad.md: no targets (each is <project>/<id>)']);
  });
});

describe('re-ranking writes only the index (check 13)', () => {
  it('changes only the order list, keeps every other line, leaves each goal note alone, and leaves no temporary file', () => {
    put(join(goals, 'a.md'), note('A', 'p/1'));
    put(join(goals, 'b.md'), note('B', 'p/2'));
    put(join(goals, '_index.md'), INDEX);
    const before = snapshot(goals);
    expect(rankGoals(goals, ['b', 'a'])).toBeNull();
    const after = snapshot(goals);
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    for (const file of Object.keys(before).filter((f) => !f.endsWith('_index.md'))) expect(after[file]).toBe(before[file]);
    expect(readFileSync(join(goals, '_index.md'), 'utf8')).toBe('---\ntitle: Goals index\norder:\n  - b\n  - a\nconfirmed: []\nkeep: me\n---\n\nFree text, kept.\n');
    expect(readdirSync(goals).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('writes nothing when the order is unchanged, and makes the index when there is none', () => {
    put(join(goals, '_index.md'), INDEX);
    const before = snapshot(goals);
    expect(rankGoals(goals, ['a', 'b'])).toBeNull();
    expect(snapshot(goals)).toEqual(before);
    rmSync(join(goals, '_index.md'));
    expect(rankGoals(goals, [])).toBeNull();
    expect(existsSync(join(goals, '_index.md'))).toBe(false);
    expect(rankGoals(goals, ['x', 'y', 'x'])).toBeNull();
    expect(readFileSync(join(goals, '_index.md'), 'utf8')).toBe('---\norder:\n  - x\n  - y\n---\n');
  });

  it('refuses an id that is not a plain name, and writes no file outside the goals folder', () => {
    put(join(goals, '_index.md'), INDEX);
    const outside = snapshot(dir, (name) => name === 'goals');
    const inside = snapshot(goals);
    for (const bad of ['../x', '..', 'a/b', 'a\\b', '', '.hidden', ' a', 'a:b']) {
      expect(rankGoals(goals, ['a', bad]), bad).toMatch(/isn't a goal id/);
      expect(confirmGoal(goals, bad), bad).toMatch(/isn't a goal id/);
    }
    expect(snapshot(goals)).toEqual(inside);
    expect(snapshot(dir, (name) => name === 'goals')).toEqual(outside);
  });
});

describe('confirming a goal', () => {
  it('adds the id to confirmed only, leaves the goal note alone, and a second confirm changes nothing', () => {
    put(join(goals, 'a.md'), note('A', 'p/1'));
    put(join(goals, '_index.md'), INDEX);
    const noteBefore = snapshot(goals)['/a.md'];
    expect(confirmGoal(goals, 'a')).toBeNull();
    expect(readFileSync(join(goals, '_index.md'), 'utf8')).toBe('---\ntitle: Goals index\norder:\n  - a\n  - b\nconfirmed:\n  - a\nkeep: me\n---\n\nFree text, kept.\n');
    expect(snapshot(goals)['/a.md']).toBe(noteBefore);
    const once = snapshot(goals);
    expect(confirmGoal(goals, 'a')).toBeNull();
    expect(snapshot(goals)).toEqual(once);
    expect(readGoals(goals).index.confirmed).toEqual(['a']);
  });

  it('refuses a goal with no note', () => {
    put(join(goals, '_index.md'), INDEX);
    expect(confirmGoal(goals, 'ghost')).toBe('there is no goal note ghost.md');
  });
});

describe('the goals folder setting (check 15)', () => {
  const settings = (value: unknown) => writeFileSync(join(dir, 'settings.json'), JSON.stringify({ goalsDir: value }));

  it('defaults to goals in the data folder, with no file or no key', () => {
    expect(goalsDirOf(dir)).toEqual({ dir: join(dir, 'goals'), note: null });
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ pauseAfterMinutes: 10 }));
    expect(goalsDirOf(dir)).toEqual({ dir: join(dir, 'goals'), note: null });
  });

  it('uses an absolute goalsDir, and ignores a relative or non-text one with a note', () => {
    const vault = join(dir, 'vault', 'Goals');
    settings(vault);
    expect(goalsDirOf(dir)).toEqual({ dir: vault, note: null });
    for (const bad of ['Goals', './Goals', 7, null, ['x'], '']) {
      settings(bad);
      const out = goalsDirOf(dir);
      expect(out.dir, String(bad)).toBe(join(dir, 'goals'));
      expect(out.note, String(bad)).toContain('goalsDir must be an absolute folder path');
    }
    expect(readGoalsDirSetting(dir).dir).toBeNull();
  });

  it('saving the pause keeps goalsDir', () => {
    const vault = join(dir, 'vault', 'Goals');
    settings(vault);
    expect(savePauseMinutes(dir, 45)).toBeNull();
    expect(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))).toEqual({ goalsDir: vault, pauseAfterMinutes: 45 });
  });
});

describe('no goal holds a job, and nothing is committed (check 16)', () => {
  it('the goals code names no version control and no child process, and writes only through the index', () => {
    for (const file of ['src/core/goals.ts', 'src/runner/goals.ts']) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).not.toMatch(/\bgit\b|child_process|execFile|spawn/i);
    }
    const runner = readFileSync('src/runner/goals.ts', 'utf8');
    // The only writes: the temporary file and rename inside saveList, whose path is `join(dir, <a fixed name>)`.
    expect(runner.match(/writeFileSync\(/g)).toHaveLength(1);
    expect(runner.match(/renameSync\(/g)).toHaveLength(1);
    expect(runner).toContain("join(dir, `.${INDEX_FILE}.");
  });
});

describe('the Goals screen reaches the folder only through rankGoals and confirmGoal', () => {
  const api = () => ({ goalsRank: async (ids: string[]) => rankGoals(goals, ids), goalsConfirm: async (id: string) => confirmGoal(goals, id) });

  it('a drop re-ranks: the index differs only in its order list, no goal note changes (done-when 2)', async () => {
    put(join(goals, 'a.md'), note('A', 'p/1'));
    put(join(goals, 'b.md'), note('B', 'p/2'));
    put(join(goals, '_index.md'), '---\ntitle: Goals index\norder:\n  - b\n  - a\nconfirmed:\n  - b\nkeep: me\n---\n\nFree text, kept.\n');
    const before = snapshot(goals);
    // Drop the second row on the first, then a drop on itself.
    expect(await rankCall(api(), ['b', 'a'], 1, 0)).toBeNull();
    const once = snapshot(goals);
    expect(await rankCall(api(), ['a', 'b'], 0, 0)).toBeNull();
    expect(snapshot(goals)).toEqual(once);
    for (const file of Object.keys(before).filter((f) => !f.endsWith('_index.md'))) expect(once[file]).toBe(before[file]);
    // Every other line (`confirmed:` and `keep:` included) is as it was: only the two order ids swapped.
    expect(readFileSync(join(goals, '_index.md'), 'utf8')).toBe('---\ntitle: Goals index\norder:\n  - a\n  - b\nconfirmed:\n  - b\nkeep: me\n---\n\nFree text, kept.\n');
    expect(readGoals(goals).index).toEqual({ order: ['a', 'b'], confirmed: ['b'] });
  });

  it('Confirm adds the id to confirmed only; the goal reads as confirmed afterwards', async () => {
    put(join(goals, 'a.md'), note('A', 'p/1'));
    put(join(goals, '_index.md'), '---\norder: [a]\n---\n');
    const noteBefore = snapshot(goals)['/a.md'];
    expect(await confirmCall(api(), 'a')).toBeNull();
    expect(readGoals(goals).index).toEqual({ order: ['a'], confirmed: ['a'] });
    expect(snapshot(goals)['/a.md']).toBe(noteBefore);
  });
});

describe('the Goals screens and the folder setting touch no goal note and no version control (done-when 9)', () => {
  const read = (file: string) => readFileSync(file, 'utf8');

  it('the view and the screens are pure: no fs, no git, no child process, no write call', () => {
    for (const file of ['src/app/goals.ts', 'src/app/renderer/Goals.tsx', 'src/app/renderer/GoalScreen.tsx']) {
      const text = read(file);
      expect(text, file).not.toMatch(/node:fs|node:child_process|\bgit\b|execFile|spawn|writeFile|renameSync|rmSync|mkdirSync/i);
    }
  });

  it('settings.ts writes one file: settings.json, through a temporary file in the data folder', () => {
    const text = read('src/runner/settings.ts');
    expect(text.match(/writeFileSync\(/g)).toHaveLength(1);
    expect(text.match(/renameSync\(/g)).toHaveLength(1);
    expect(text).toContain('renameSync(tmp, settingsPath(dataDir))');
    // saveGoalsDir only looks at the folder (statSync); it never reads or lists it.
    const save = text.slice(text.indexOf('export function saveGoalsDir'), text.indexOf('/** The runner'));
    expect(save).not.toMatch(/readdirSync|readFileSync|mkdirSync|writeFileSync|appendFileSync/);
    expect(save).toContain('statSync(path)');
  });

  it("main.ts's goals calls reach the folder only through rankGoals and confirmGoal", () => {
    const main = read('src/app/main.ts');
    const block = main.slice(main.indexOf('const goalsDone'), main.indexOf('const goalsDone') + 900);
    expect(block).toContain('rankGoals(');
    expect(block).toContain('confirmGoal(');
    expect(block).toContain('saveGoalsDir(');
    expect(block).not.toMatch(/writeFile|renameSync|mkdirSync|git/);
    // No other caller writes the goals folder.
    for (const file of ['src/app/main.ts', 'src/runner/projects.ts']) expect(read(file), file).not.toMatch(/INDEX_FILE|_index\.md.*write/);
  });
});

describe('ctl goals and keep going, on a real Projects', () => {
  let store: Store;
  const repos = [{ name: 'r1', path: 'C:/r/r1' }];

  beforeEach(() => {
    store = new Store(join(dir, 'jobs.sqlite'));
    mkdirSync(join(dir, 'projects'));
    const project = (name: string, jobs: object[]) => JSON.stringify({ name, goal: 'g', phases: [{ name: 'One', jobs }] });
    const job = (id: string, dependsOn: string[] = []) => ({ id, request: `Do ${id}`, repo: 'r1', dependsOn, doneWhen: 'x' });
    writeFileSync(join(dir, 'projects', 'a.json'), project('a', [job('A1')]));
    writeFileSync(join(dir, 'projects', 'b.json'), project('b', [job('B1'), job('B2', ['B1'])]));
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ goalsDir: goals }));
  });
  afterEach(() => store.close());

  const projectsOf = (added: string[] = []) =>
    new Projects({
      dataDir: dir,
      store,
      add: async (input) => {
        const made = createJob({ ...input, baseBranch: 'main' }, '2026-12-17T10:00:00.000Z');
        store.saveJob(made);
        added.push(`${input.project?.project}/${input.project?.plannedId}`);
        return made;
      },
      repos: () => repos,
      newId: () => 'job-g1',
    });

  it('prints one line per goal in rank order, reads only, and starts no job', async () => {
    put(join(goals, 'one.md'), note('One', 'a/A1'));
    put(join(goals, 'two.md'), note('Two', 'b/B2'));
    put(join(goals, '_index.md'), '---\norder: [two, one]\n---\n');
    const added: string[] = [];
    const run = control({} as Runner, store, () => {}, undefined, projectsOf(added));
    const before = snapshot(dir, (name) => name.startsWith('jobs.sqlite'));
    const jobsBefore = store.allJobs().length;
    const out = await run('goals');
    expect(out.split('\n')).toEqual([
      '1. Two · 0 of 2 merged · next b/B1 · 0 waiting on you · longest chain 2',
      '2. One · 0 of 1 merged · next a/A1 · 0 waiting on you · longest chain 1',
    ]);
    await run('goals');
    expect(snapshot(dir, (name) => name.startsWith('jobs.sqlite'))).toEqual(before);
    expect(store.allJobs()).toHaveLength(jobsBefore);
    expect(added).toEqual([]);
  });

  it('says so with no goals, and in a host with no projects', async () => {
    expect(await control({} as Runner, store, () => {}, undefined, projectsOf())('goals')).toBe(`no goals (put notes in ${goals})`);
    expect(await control({} as Runner, store, () => {})('goals')).toBe('goals are not set up here');
  });

  it('keep going with no goals starts in project order (a first)', async () => {
    store.setKeepGoing('a', true, AT);
    store.setKeepGoing('b', true, AT);
    const plain: string[] = [];
    await projectsOf(plain).tick();
    expect(plain).toEqual(['a/A1']);
  });

  it("with a goal on b, keep going starts b's job first on the contested repo (check 12)", async () => {
    put(join(goals, 'g.md'), note('G', 'b/B1'));
    store.setKeepGoing('a', true, AT);
    store.setKeepGoing('b', true, AT);
    const added: string[] = [];
    await projectsOf(added).tick();
    expect(added).toEqual(['b/B1']);
  });

  it('a goals folder that is a file means no ranking, never a failed pass', async () => {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ goalsDir: join(dir, 'projects', 'a.json') }));
    store.setKeepGoing('a', true, AT);
    store.setKeepGoing('b', true, AT);
    const added: string[] = [];
    await projectsOf(added).tick();
    expect(added).toEqual(['a/A1']);
  });
});
