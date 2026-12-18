// The phone's add-job (done-when checks 1-9 and 11): an action queued in NEURO plans a job in a project through the
// real Add a job code (Projects.add, addPlanned), over a real project file, and does nothing else: nothing starts, no
// existing job changes, a refusal comes back with its reason, and the activity says "from NEURO".

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { windowActions } from '../../src/app/actions.js';
import { type PhoneAction, type PhoneDeps, applyAction } from '../../src/app/phone.js';
import { LIMITS } from '../../src/app/report.js';
import { createJob } from '../../src/core/job.js';
import { type AddJob, Projects } from '../../src/runner/projects.js';
import { Store } from '../../src/store/store.js';

const AT = '2026-12-18T10:00:00.000Z';
const REPOS = [
  { name: 'r1', path: 'C:/secret/r1' },
  { name: 'r2', path: 'C:/secret/r2' },
];
let dir: string;
let store: Store;
let add: ReturnType<typeof vi.fn<AddJob>>;
let notes: { key: string; text: string }[];
let projects: Projects;
let start: ReturnType<typeof vi.spyOn>;
let deps: PhoneDeps;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-phone-add-'));
  store = new Store(join(dir, 'jobs.sqlite'));
  add = vi.fn<AddJob>(async () => {
    throw new Error('the phone must start nothing');
  });
  projects = new Projects({ dataDir: dir, store, add, repos: () => REPOS, now: () => new Date(AT), newId: () => 'job-1' });
  start = vi.spyOn(projects, 'start');
  notes = [];
  const runner = { dispatch: vi.fn(), answerApproval: vi.fn(), markMerged: vi.fn(), mergeNow: vi.fn(), mergeWhenReady: vi.fn() };
  deps = {
    waits: () => [],
    jobs: () => store.allJobs(),
    actions: windowActions({ runner: runner as never, projects }),
    note: (key, text) => notes.push({ key, text }),
  };
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const file = (name: string): string => join(dir, 'projects', `${name}.json`);
function writeProject(name: string, body: unknown): void {
  mkdirSync(join(dir, 'projects'), { recursive: true });
  writeFileSync(file(name), JSON.stringify(body, null, 2));
}
const text = (name: string): string => readFileSync(file(name), 'utf8');
const raw = (name: string): { phases: { name: string; jobs: Record<string, unknown>[] }[] } => JSON.parse(text(name)) as never;
const ids = (name: string, phase: number): string[] => (raw(name).phases[phase]?.jobs ?? []).map((j) => String(j.id));

const job = (id: string, moscow: string): Record<string, unknown> => ({ id, request: `Do ${id}`, repo: 'r1', dependsOn: [], doneWhen: 'x', moscow });
/** Phase "Now": D1 must, D2 should, D3 could; phase "Later": E1. */
const open = (): object => ({ name: 'Test', goal: 'g', phases: [{ name: 'Now', jobs: [job('D1', 'must'), job('D2', 'should'), job('D3', 'could')] }, { name: 'Later', jobs: [job('E1', 'should')] }] });

/** Every planned job merged: its job is in Done, not closed. */
function mergeAll(project: string, plannedIds: string[]): void {
  for (const id of plannedIds) {
    const made = createJob({ id: `job-${id}`, request: id, kind: 'build', repoPath: 'C:/secret/r1', baseBranch: 'main' }, AT);
    store.saveJob({ ...made, project: { project, plannedId: id }, stage: 'done', closed: null, prUrl: 'https://github.com/o/r/pull/1' });
  }
}

let nextAction = 1;
const send = (ref: string, job: unknown, over: Partial<PhoneAction> = {}): Promise<{ result: string; reason: string | null }> =>
  applyAction({ id: nextAction++, target: 'project', ref, verb: 'add-job', answerId: null, note: null, on: null, job, ...over }, deps);
const neuro = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  repo: 'r2',
  request: 'Fix the export',
  doneWhen: 'The export works',
  moscow: 'should',
  neuroTask: { id: 'task-41', title: 'Fix the export' },
  ...over,
});

describe('add-job plans a job through Add a job and nothing else (checks 1, 2, 8, 9)', () => {
  it('adds a planned job at the bottom of its band in the current phase, offered, with the NEURO task kept', async () => {
    writeProject('test', open());
    const before = raw('test');
    expect(await send('Test', neuro())).toEqual({ result: 'done', reason: null });

    expect(ids('test', 0)).toEqual(['D1', 'D2', 'D4', 'D3']);
    expect(raw('test').phases[0]?.jobs[2]).toEqual({
      id: 'D4',
      request: 'Fix the export',
      repo: 'r2',
      dependsOn: [],
      doneWhen: 'The export works',
      moscow: 'should',
      neuroTask: { id: 'task-41', title: 'Fix the export' },
    });
    const view = projects.views().projects[0]?.phases[0]?.jobs.find((j) => j.id === 'D4');
    expect(view).toMatchObject({ state: 'offered', jobId: null, repo: 'r2' });

    // Every other job, and the other phase, is exactly as it was.
    const after = raw('test');
    expect(after.phases[0]?.jobs.filter((j) => j.id !== 'D4')).toEqual(before.phases[0]?.jobs);
    expect(after.phases[1]).toEqual(before.phases[1]);
  });

  it('starts nothing: no job is made, and start, skip, move and keep-going are never called', async () => {
    writeProject('test', open());
    const skip = vi.spyOn(projects, 'skip');
    const move = vi.spyOn(projects, 'move');
    const keep = vi.spyOn(projects, 'setKeepGoing');
    expect((await send('Test', neuro())).result).toBe('done');
    expect(store.allJobs()).toEqual([]);
    expect(add).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(skip).not.toHaveBeenCalled();
    expect(move).not.toHaveBeenCalled();
    expect(keep).not.toHaveBeenCalled();
    expect(store.dismissals()).toEqual([]);
  });

  it('takes the rating given, should when none, and a done when naming the task when blank', async () => {
    writeProject('test', open());
    const { doneWhen: _drop, moscow: _rating, ...bare } = neuro();
    expect((await send('Test', { ...bare, doneWhen: '  ', moscow: 'must' })).result).toBe('done');
    expect((await send('Test', { ...bare, neuroTask: { id: 'task-42', title: 'Other' } })).result).toBe('done');
    const added = raw('test').phases[0]?.jobs.filter((j) => j.neuroTask !== undefined);
    expect(added?.map((j) => [j.id, j.moscow, j.doneWhen])).toEqual([
      ['D4', 'must', 'The work in NEURO task "Fix the export" is done.'],
      ['D5', 'should', 'The work in NEURO task "Other" is done.'],
    ]);
    expect(ids('test', 0)).toEqual(['D1', 'D4', 'D2', 'D5', 'D3']);
  });

  it('notes "added from NEURO" once, under the planned job\'s key', async () => {
    writeProject('test', open());
    await send('test', neuro());
    expect(notes).toEqual([{ key: 'project:Test/D4', text: 'added from NEURO: Fix the export' }]);
  });
});

describe('add-job refuses with its reason and writes nothing (checks 3-7, 8, 9)', () => {
  const refuses = async (ref: string, job: unknown, why: RegExp, name = 'test'): Promise<void> => {
    const before = text(name);
    const jobsBefore = JSON.stringify(store.allJobs());
    const r = await send(ref, job);
    expect(r.result).toBe('refused');
    expect(r.reason).toMatch(why);
    expect((r.reason ?? '').length).toBeGreaterThan(0);
    expect((r.reason ?? '').length).toBeLessThanOrEqual(LIMITS.reason);
    expect(text(name)).toBe(before);
    expect(JSON.stringify(store.allJobs())).toBe(jobsBefore);
    expect(add).not.toHaveBeenCalled();
  };

  it('an unknown project', async () => {
    writeProject('test', open());
    await refuses('Nope', neuro(), /^no project called Nope$/);
    // No project to put the line under: nothing is noted.
    expect(notes).toEqual([]);
  });

  it('a repo that is not in repos.json, naming it', async () => {
    writeProject('test', open());
    await refuses('Test', neuro({ repo: 'ghost' }), /ghost/);
    expect(notes).toEqual([{ key: 'project:Test', text: expect.stringMatching(/^refused from NEURO \(add-job\): .*ghost/) }]);
  });

  it('a closed project: every planned job merged', async () => {
    writeProject('done', { name: 'Done', goal: 'g', phases: [{ name: 'Only', jobs: [job('Z1', 'should')] }] });
    mergeAll('Done', ['Z1']);
    await refuses('Done', neuro(), /Done is closed: every job in it has merged/, 'done');
    expect(notes[0]?.text).toMatch(/^refused from NEURO \(add-job\): Done is closed/);
  });

  it('a project with no phase yet', async () => {
    writeProject('new', { name: 'Fresh', goal: 'g', phases: [] });
    await refuses('Fresh', neuro(), /Fresh has no phase yet: plan its first phase on the laptop/, 'new');
  });

  it('a NEURO task already added, in the same project or another, ignoring case, and a different task is accepted', async () => {
    writeProject('test', open());
    writeProject('other', { name: 'Other', goal: 'g', phases: [{ name: 'P', jobs: [job('O1', 'should')] }] });
    expect((await send('Test', neuro())).result).toBe('done');
    await refuses('Test', neuro({ request: 'Again' }), /^NEURO task task-41 is already in Test as D4$/);
    await refuses('Other', neuro({ neuroTask: { id: 'TASK-41', title: 'Same' } }), /^NEURO task TASK-41 is already in Test as D4$/, 'other');
    expect(notes.at(-1)?.text).toMatch(/^refused from NEURO \(add-job\): NEURO task TASK-41 is already in Test as D4/);
    expect((await send('Other', neuro({ neuroTask: { id: 'task-99', title: 'Different' } }))).result).toBe('done');
  });

  it.each([
    ['a missing repo', { repo: undefined }, /needs a repo/],
    ['a repo that is not text', { repo: 4 }, /needs a repo/],
    ['a blank request', { request: '  ' }, /needs a request/],
    ['a request that is not text', { request: ['x'] }, /needs a request/],
    ['no neuroTask', { neuroTask: undefined }, /neuroTask/],
    ['no neuroTask id', { neuroTask: { title: 'T' } }, /neuroTask\.id/],
    ['an id with a space', { neuroTask: { id: 'task 41', title: 'T' } }, /neuroTask\.id/],
    ['an id with a slash', { neuroTask: { id: '../41', title: 'T' } }, /neuroTask\.id/],
    ['an id of 61 characters', { neuroTask: { id: 'a'.repeat(61), title: 'T' } }, /neuroTask\.id/],
    ['a rating that is not one', { moscow: 'urgent' }, /moscow/],
    ['a done when that is not text', { doneWhen: 7 }, /doneWhen/],
  ])('%s is refused naming the field', async (_what, over, why) => {
    writeProject('test', open());
    await refuses('Test', neuro(over), why);
  });

  it('no job at all', async () => {
    writeProject('test', open());
    await refuses('Test', undefined, /needs a job/);
    await refuses('Test', 'a string', /needs a job/);
  });

  it('a verb other than add-job, start and keep-going on a project is refused as before', async () => {
    writeProject('test', open());
    for (const verb of ['skip', 'move', 'delete', 'change', 'add']) {
      const r = await send('Test', neuro(), { verb });
      expect(r).toEqual({ result: 'refused', reason: `${verb} isn't allowed from the phone` });
    }
    expect(text('test')).toBe(JSON.stringify(open(), null, 2));
  });
});

describe('the task is kept and read back (check 11)', () => {
  it('a file with no neuroTask loads and views as it did, and the Add a job form adds without one', () => {
    writeProject('test', open());
    expect(projects.views().errors).toEqual([]);
    expect(JSON.stringify(projects.views().projects)).not.toContain('neuroTask');
    expect(projects.add('Test', 'Now', [{ request: 'By hand', repo: 'r1', doneWhen: 'It is', moscow: 'should', dependsOn: [] }])).toBeNull();
    expect(raw('test').phases[0]?.jobs.find((j) => j.id === 'D4')).toEqual({ id: 'D4', request: 'By hand', repo: 'r1', dependsOn: [], doneWhen: 'It is', moscow: 'should' });
  });

  it('a hand-written neuroTask that is not { id, title } makes the file refuse with the reason', () => {
    writeProject('test', { name: 'Test', goal: 'g', phases: [{ name: 'Now', jobs: [{ ...job('D1', 'must'), neuroTask: { id: 'a b' } }] }] });
    expect(projects.views().errors[0]?.reason).toMatch(/neuroTask\.id/);
  });

  it('scrubs a title that holds a secret and cuts a long one to 120 characters', async () => {
    writeProject('test', open());
    await send('Test', neuro({ neuroTask: { id: 't1', title: `key ghp_abcdefghijklmnopqrstuvwxyz0123456789 ${'word '.repeat(60)}` } }));
    const title = String((raw('test').phases[0]?.jobs.find((j) => j.id === 'D4')?.neuroTask as { title: string }).title);
    expect(title).not.toContain('ghp_');
    expect(title.length).toBeLessThanOrEqual(120);
  });
});
