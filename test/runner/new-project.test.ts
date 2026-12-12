// New project's Plan the first phase (Projects.createAndPlan, createProject) and the project screen's Plan the next
// phase (Projects.planNext), on a scratch data folder with a fake runner `add`.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createJob } from '../../src/core/job.js';
import { phaseLine, takenName } from '../../src/core/project.js';
import { type AddJob, Projects, addPhase, createProject, readProjects } from '../../src/runner/projects.js';
import { Store } from '../../src/store/store.js';

let dir: string;
let store: Store;
const REPOS = [{ name: 'r1', path: 'C:/r/r1' }];
const BRIEF = 'C:/vault/Projects/Tally/brief.md';
const isFile = (path: string): boolean => path === BRIEF;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-new-project-'));
  store = new Store(join(dir, 'jobs.sqlite'));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const projectsDir = (): string => join(dir, 'projects');
function writeProject(file: string, body: unknown): void {
  mkdirSync(projectsDir(), { recursive: true });
  writeFileSync(join(projectsDir(), file), typeof body === 'string' ? body : JSON.stringify(body));
}
/** Every file in the projects folder with its text, to show nothing was written or changed. */
const snapshot = (): Record<string, string> =>
  existsSync(projectsDir()) ? Object.fromEntries(readdirSync(projectsDir()).sort().map((f) => [f, readFileSync(join(projectsDir(), f), 'utf8')])) : {};
const ARIADNE = { name: 'ARIADNE', goal: 'Run dev jobs', phases: [{ name: 'Engine', jobs: [{ id: 'A', request: 'Do A', repo: 'r1', doneWhen: 'A is done' }] }] };

function fakeAdd(fail?: string) {
  const calls: Parameters<AddJob>[0][] = [];
  const add: AddJob = async (input) => {
    calls.push(input);
    if (fail) throw new Error(fail);
    const job = createJob({ ...input, baseBranch: '' }, '2026-12-12T10:00:00.000Z');
    store.saveJob(job);
    return job;
  };
  return { add, calls };
}
const projects = (add: AddJob): Projects =>
  new Projects({ dataDir: dir, store, add, repos: () => REPOS, now: () => new Date('2026-12-12T10:00:00Z'), newId: () => 'job-plan1' });

describe("New project's Plan the first phase (check 5)", () => {
  it('writes the project with its name and goal and no phases, then adds its planning job; keep going is off', async () => {
    const { add, calls } = fakeAdd();
    const p = projects(add);
    expect(await p.createAndPlan('Tally', 'Track the money', BRIEF, 'one lane at a time', isFile)).toBeNull();

    expect(Object.keys(snapshot())).toEqual(['tally.json']);
    expect(JSON.parse(snapshot()['tally.json']!)).toEqual({ name: 'Tally', goal: 'Track the money', phases: [] });
    const read = readProjects(dir, REPOS);
    expect(read.errors).toEqual([]);
    expect(read.projects.map((x) => [x.name, x.goal, x.phases])).toEqual([['Tally', 'Track the money', []]]);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ id: 'job-plan1', kind: 'plan-phase', repoPath: '', ticketKey: null, planning: { project: 'Tally', brief: BRIEF } });
    expect(calls[0]!.request).toBe(`Plan a phase of Tally from ${BRIEF}\n\nNick's note: one lane at a time`);

    expect(store.keepGoing('Tally')).toBe(false);
    const view = p.view('Tally')!;
    expect(view.keepGoing).toBe(false);
    expect(phaseLine(view)).toBe('No phase planned yet');
  });

  it('with no note, the request has none; a goal over several lines is kept as one', async () => {
    const { add, calls } = fakeAdd();
    expect(await projects(add).createAndPlan('  Tally ', 'Track\n  the money ', `"${BRIEF}"`, '  ', isFile)).toBeNull();
    expect(calls[0]!.request).toBe(`Plan a phase of Tally from ${BRIEF}`);
    expect(JSON.parse(snapshot()['tally.json']!)).toEqual({ name: 'Tally', goal: 'Track the money', phases: [] });
  });

  it('if the job fails to start, the project stays, to plan from Open project, and says so', async () => {
    const { add } = fakeAdd('the store is closed');
    expect(await projects(add).createAndPlan('Tally', 'Track the money', BRIEF, '', isFile)).toBe(
      "Tally is made, but its planning job didn't start: the store is closed. Plan it from Open project.",
    );
    expect(readProjects(dir, REPOS).projects.map((x) => x.name)).toEqual(['Tally']);
  });
});

describe('a duplicate name (check 6)', () => {
  it('refuses a name a project already has, in any case, and writes nothing and adds no job', async () => {
    writeProject('ariadne.json', ARIADNE);
    store.setKeepGoing('ARIADNE', true, '2026-12-01T10:00:00.000Z');
    const before = snapshot();
    const { add, calls } = fakeAdd();
    for (const name of ['ariadne', 'ARIADNE', ' Ariadne ']) {
      expect(await projects(add).createAndPlan(name, 'Another goal', BRIEF, '', isFile)).toBe(takenName('ARIADNE'));
    }
    expect(takenName('ARIADNE')).toBe("There's already a project called ARIADNE: open it from Open project.");
    expect(snapshot()).toEqual(before);
    expect(calls).toEqual([]);
    // The existing project's keep going is left as it was.
    expect(store.keepGoing('ARIADNE')).toBe(true);
  });

  it("refuses while a project file doesn't load: it may be that project", async () => {
    writeProject('half.json', '{ "name": "Tally", "goal": "x", ');
    const before = snapshot();
    const { add, calls } = fakeAdd();
    expect(await projects(add).createAndPlan('Tally', 'Track the money', BRIEF, '', isFile)).toMatch(
      /Tally isn't among the projects, but a project file doesn't load \(half\.json: .*\): fix it first, as it may be Tally/,
    );
    expect(snapshot()).toEqual(before);
    expect(calls).toEqual([]);
  });

  it('refuses when the new file name is already taken by another project', async () => {
    writeProject('tally.json', { ...ARIADNE, name: 'Other' });
    const before = snapshot();
    const { add, calls } = fakeAdd();
    expect(await projects(add).createAndPlan('Tally', 'Track the money', BRIEF, '', isFile)).toMatch(/tally\.json is already in the projects folder/);
    expect(snapshot()).toEqual(before);
    expect(calls).toEqual([]);
  });

  it('createProject itself refuses the same', () => {
    writeProject('ariadne.json', ARIADNE);
    expect(() => createProject(dir, 'ariadne', 'x', REPOS)).toThrow(takenName('ARIADNE'));
    expect(() => createProject(dir, '  ', 'x', REPOS)).toThrow('Name the project.');
    expect(() => createProject(dir, 'Tally', ' ', REPOS)).toThrow('Give the project its goal, in one line.');
  });
});

describe('the brief and the goal are checked before anything is written (check 7)', () => {
  it('refuses a blank brief, a path not from the drive, or no file there, with the existing messages', async () => {
    const { add, calls } = fakeAdd();
    const p = projects(add);
    expect(await p.createAndPlan('Tally', 'Track the money', '  ', '', isFile)).toBe("Give the brief's full path: the note or file the phase is planned from.");
    expect(await p.createAndPlan('Tally', 'Track the money', 'Projects/brief.md', '', isFile)).toMatch(/^Give the brief's full path, from the drive/);
    expect(await p.createAndPlan('Tally', 'Track the money', 'C:/vault/nothing.md', '', isFile)).toBe("There's no file at C:/vault/nothing.md.");
    expect(snapshot()).toEqual({});
    expect(calls).toEqual([]);
  });

  it('refuses a blank name or goal, and writes nothing', async () => {
    const { add, calls } = fakeAdd();
    const p = projects(add);
    expect(await p.createAndPlan(' ', 'Track the money', BRIEF, '', isFile)).toBe('Name the project.');
    expect(await p.createAndPlan('Tally', ' ', BRIEF, '', isFile)).toBe('Give the project its goal, in one line.');
    expect(snapshot()).toEqual({});
    expect(calls).toEqual([]);
  });
});

describe('a project with no phase yet (check 8)', () => {
  it('loads with "phases": [], while a file with no phases at all is still an error', () => {
    writeProject('tally.json', { name: 'Tally', goal: 'Track the money', phases: [] });
    writeProject('none.json', { name: 'None', goal: 'x' });
    const read = readProjects(dir, REPOS);
    expect(read.projects.map((x) => x.name)).toEqual(['Tally']);
    expect(read.errors).toEqual([{ file: 'none.json', reason: 'needs "phases": a list of { "name", "jobs" }' }]);
  });

  it("an approved phase is appended to its file, the goal staying the file's", () => {
    createProject(dir, 'Tally', 'Track the money', REPOS);
    const planMd = `# Phase\n\n\`\`\`json\n${JSON.stringify({ phase: { name: 'First', jobs: [{ id: 'T1', request: 'Do T1', repo: 'r1', dependsOn: [], doneWhen: 'T1 is done' }] } })}\n\`\`\`\n`;
    expect(addPhase(dir, 'Tally', planMd, REPOS)).toEqual({ file: 'tally.json', added: true });
    const saved = JSON.parse(snapshot()['tally.json']!) as { goal: string; phases: { name: string }[] };
    expect(saved.goal).toBe('Track the money');
    expect(saved.phases.map((x) => x.name)).toEqual(['First']);
    expect(Object.keys(snapshot())).toEqual(['tally.json']);
  });
});

describe("Open project's Plan the next phase (check 11)", () => {
  it("adds a planning job for that project, under the project's own name, and writes no file", async () => {
    writeProject('ariadne.json', ARIADNE);
    const before = snapshot();
    const { add, calls } = fakeAdd();
    expect(await projects(add).planNext('ariadne', BRIEF, 'the NOVA lane next', isFile)).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ kind: 'plan-phase', planning: { project: 'ARIADNE', brief: BRIEF } });
    expect(calls[0]!.request).toBe(`Plan a phase of ARIADNE from ${BRIEF}\n\nNick's note: the NOVA lane next`);
    expect(snapshot()).toEqual(before);
  });

  it('refuses an unknown project, or a brief with no file, and adds nothing', async () => {
    writeProject('ariadne.json', ARIADNE);
    const { add, calls } = fakeAdd();
    const p = projects(add);
    expect(await p.planNext('Nope', BRIEF, '', isFile)).toBe('no project called Nope');
    expect(await p.planNext('ARIADNE', 'C:/vault/nothing.md', '', isFile)).toBe("There's no file at C:/vault/nothing.md.");
    expect(calls).toEqual([]);
  });
});
