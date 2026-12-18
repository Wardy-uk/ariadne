// Add a job, saved to the project file (done-when checks 1-3, 5-8 and 11): the next free id at its band's end, a bad
// job refused with its reason and the file untouched, a new phase in a project with none, a work item's ticket, a key
// already in a project, a ticket that isn't a key, a planned job with a ticket started as a ticket job, and an old file
// unchanged.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { jobFromBox } from '../../src/app/request.js';
import { type Job, createJob } from '../../src/core/job.js';
import { transition } from '../../src/core/machine.js';
import type { PlannedDraft } from '../../src/core/workitem.js';
import { type AddJob, Projects, addPlanned, readProjects, setSearch } from '../../src/runner/projects.js';
import { Store } from '../../src/store/store.js';

let dir: string;
let store: Store;
const REPOS = [
  { name: 'r1', path: 'C:/r/r1' },
  { name: 'r2', path: 'C:/r/r2' },
];
const AT = '2026-12-13T10:00:00.000Z';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-projects-add-'));
  store = new Store(join(dir, 'jobs.sqlite'));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const file = (name = 'ariadne.json'): string => join(dir, 'projects', name);
function writeProject(name: string, body: unknown): void {
  mkdirSync(join(dir, 'projects'), { recursive: true });
  writeFileSync(file(name), JSON.stringify(body, null, 2));
}
const raw = (name = 'ariadne.json'): Record<string, unknown> => JSON.parse(readFileSync(file(name), 'utf8')) as Record<string, unknown>;
const bytes = (name = 'ariadne.json'): string => readFileSync(file(name), 'utf8');

/** Phase "Old": D1..D20 family (D1, D20); phase "Now": D18 Must, D19 Should, N5 Could, W1 Won't; an unknown key kept. */
function ariadne() {
  return {
    name: 'Ariadne',
    goal: 'Run dev jobs',
    owner: 'kept as written',
    phases: [
      { name: 'Old', jobs: [{ id: 'D1', request: 'One', repo: 'r1', dependsOn: [], doneWhen: 'x' }, { id: 'D20', request: 'Twenty', repo: 'r1', dependsOn: [], doneWhen: 'x', extra: 1 }] },
      {
        name: 'Now',
        jobs: [
          { id: 'D18', request: 'Must one', repo: 'r1', dependsOn: [], doneWhen: 'x', moscow: 'must' },
          { id: 'D19', request: 'Should one', repo: 'r1', dependsOn: [], doneWhen: 'x' },
          { id: 'N5', request: 'Could one', repo: 'r2', dependsOn: [], doneWhen: 'x', moscow: 'could' },
          { id: 'W1', request: 'Never', repo: 'r2', dependsOn: [], doneWhen: 'x', moscow: 'wont' },
        ],
      },
    ],
  };
}

const draft = (over: Partial<PlannedDraft> = {}): PlannedDraft => ({ request: 'Add the thing', repo: 'r1', doneWhen: 'The thing is there', moscow: 'should', dependsOn: [], ...over });
const idsIn = (phase: number, name = 'ariadne.json'): string[] => ((raw(name).phases as { jobs: { id: string }[] }[])[phase]?.jobs ?? []).map((j) => j.id);

function projects(add: AddJob = async () => createJob({ id: 'x', request: 'x', kind: 'build', repoPath: 'x', baseBranch: 'main' }, AT)) {
  let n = 0;
  return new Projects({ dataDir: dir, store, add, repos: () => REPOS, now: () => new Date(AT), newId: () => `job-${++n}` });
}

describe('Add a job by hand (checks 1-3)', () => {
  it('saves a valid job with the next id of its family, at the end of its band, leaving everything else as it was', () => {
    writeProject('ariadne.json', ariadne());
    const before = raw();
    expect(addPlanned(dir, 'Ariadne', 'Now', [draft({ moscow: 'must', dependsOn: ['D1'] })], REPOS)).toEqual({ ids: ['D21'] });
    // After the last Must, before the first Should.
    expect(idsIn(1)).toEqual(['D18', 'D21', 'D19', 'N5', 'W1']);
    const after = raw();
    const added = (after.phases as { jobs: Record<string, unknown>[] }[])[1]?.jobs[1];
    expect(added).toEqual({ id: 'D21', request: 'Add the thing', repo: 'r1', dependsOn: ['D1'], doneWhen: 'The thing is there', moscow: 'must' });
    // Every other job, field and top-level key unchanged: take the new job out and it is the file as it was.
    (after.phases as { jobs: unknown[] }[])[1]?.jobs.splice(1, 1);
    expect(after).toEqual(before);
  });

  it('puts a Could after the last Could and before the Won\'t, and a Should after the last Should', () => {
    writeProject('ariadne.json', ariadne());
    expect(addPlanned(dir, 'Ariadne', 'Now', [draft({ moscow: 'could' })], REPOS)).toEqual({ ids: ['D21'] });
    expect(addPlanned(dir, 'Ariadne', 'Now', [draft({ moscow: 'should' })], REPOS)).toEqual({ ids: ['D22'] });
    expect(idsIn(1)).toEqual(['D18', 'D19', 'D22', 'N5', 'D21', 'W1']);
  });

  it('skips an id already taken anywhere in the project', () => {
    const body = ariadne();
    body.phases[0]?.jobs.push({ id: 'D21', request: 'Taken', repo: 'r1', dependsOn: [], doneWhen: 'x' });
    writeProject('ariadne.json', body);
    expect(addPlanned(dir, 'Ariadne', 'Now', [draft()], REPOS)).toEqual({ ids: ['D22'] });
  });

  it.each([
    ['an unknown repo', draft({ repo: 'r9' }), /no repo called r9 in repos.json/],
    ['a dependency not in the project', draft({ dependsOn: ['Z9'] }), /it depends on Z9, which isn't in this project/],
    ['a blank request', draft({ request: '  ' }), /write its request/],
    ['a blank done when', draft({ doneWhen: '' }), /write what done looks like/],
    ['a blank repo', draft({ repo: '' }), /pick its repo/],
  ])('refuses %s with its reason, and the file is byte for byte as it was', (_what, bad, reason) => {
    writeProject('ariadne.json', ariadne());
    const before = bytes();
    const said = addPlanned(dir, 'Ariadne', 'Now', [bad], REPOS);
    expect(said).toMatch(reason);
    expect(bytes()).toBe(before);
  });

  it('takes an unknown repo when the project has an Add a repo step for it', () => {
    const body = ariadne();
    (body.phases[0]?.jobs as object[]).push({ id: 'add-ios', kind: 'add-repo', repo: 'ios' });
    writeProject('ariadne.json', body);
    expect(addPlanned(dir, 'Ariadne', 'Now', [draft({ repo: 'ios' })], REPOS)).toEqual({ ids: ['D21'] });
  });

  it("refuses a new phase named as an existing one in another case, and a phase that isn't named", () => {
    writeProject('ariadne.json', ariadne());
    expect(addPlanned(dir, 'Ariadne', 'now', [draft()], REPOS)).toMatch(/already has a phase called Now/);
    expect(addPlanned(dir, 'Ariadne', ' ', [draft()], REPOS)).toMatch(/Pick the phase/);
  });

  it('a project with "phases": [] takes a job into a newly named phase', () => {
    writeProject('fresh.json', { name: 'Fresh', goal: 'Start small', phases: [] });
    expect(addPlanned(dir, 'Fresh', 'First steps', [draft()], REPOS)).toEqual({ ids: ['J1'] });
    expect(raw('fresh.json').phases).toEqual([
      { name: 'First steps', jobs: [{ id: 'J1', request: 'Add the thing', repo: 'r1', dependsOn: [], doneWhen: 'The thing is there', moscow: 'should' }] },
    ]);
    expect(readProjects(dir, REPOS).errors).toEqual([]);
  });

  it('through Projects.add, says null once saved and tells the window', () => {
    writeProject('ariadne.json', ariadne());
    let changes = 0;
    const p = new Projects({ dataDir: dir, store, add: async () => { throw new Error('never'); }, repos: () => REPOS, onChange: () => changes++ });
    expect(p.add('ariadne', 'Now', [draft()])).toBeNull();
    expect(changes).toBe(1);
    expect(p.add('Ariadne', 'Now', [draft({ repo: 'r9' })])).toMatch(/no repo called r9/);
    expect(changes).toBe(1);
    expect(p.add('Nope', 'Now', [draft()])).toBe('no project called Nope');
  });
});

describe('Add from Jira (checks 5-7)', () => {
  const fromJira = (over: Partial<PlannedDraft> = {}): PlannedDraft =>
    draft({ request: 'Export does nothing\n\nClicking Export does nothing.', doneWhen: 'Export downloads a CSV', moscow: 'must', ticket: 'nd-701', ...over });

  it('writes a ticked item as a planned job with its ticket (upper case), request, done when and band', () => {
    writeProject('ariadne.json', ariadne());
    expect(addPlanned(dir, 'Ariadne', 'Now', [fromJira(), fromJira({ ticket: 'ND-702', moscow: 'could', request: 'Second' })], REPOS)).toEqual({ ids: ['D21', 'D22'] });
    const jobs = (raw().phases as { jobs: Record<string, unknown>[] }[])[1]?.jobs ?? [];
    expect(jobs.find((j) => j.id === 'D21')).toEqual({
      id: 'D21',
      request: 'Export does nothing\n\nClicking Export does nothing.',
      repo: 'r1',
      dependsOn: [],
      doneWhen: 'Export downloads a CSV',
      moscow: 'must',
      ticket: 'ND-701',
    });
    expect(idsIn(1)).toEqual(['D18', 'D21', 'D19', 'N5', 'D22', 'W1']);
    const view = projects().view('Ariadne');
    expect(view?.phases[1]?.jobs.find((j) => j.id === 'D21')?.ticket).toBe('ND-701');
  });

  it('refuses an item with no acceptance criteria and no done when typed, naming its key, and writes nothing', () => {
    writeProject('ariadne.json', ariadne());
    const before = bytes();
    expect(addPlanned(dir, 'Ariadne', 'Now', [fromJira(), fromJira({ ticket: 'ND-702', doneWhen: ' ' })], REPOS)).toBe(
      'ND-702 has no acceptance criteria: write what done looks like',
    );
    expect(bytes()).toBe(before);
  });

  it('refuses a key already a ticket in any project, case ignored, with the project and id, and writes nothing', () => {
    writeProject('ariadne.json', ariadne());
    writeProject('other.json', { name: 'Other', goal: 'g', phases: [{ name: 'P', jobs: [{ id: 'B2', request: 'r', repo: 'r1', doneWhen: 'd', ticket: 'ND-7' }] }] });
    const before = bytes();
    expect(addPlanned(dir, 'Ariadne', 'Now', [fromJira({ ticket: 'nd-7' })], REPOS)).toBe('ND-7 is already in Other as B2');
    expect(bytes()).toBe(before);
    // In this project too, and twice in one batch.
    expect(addPlanned(dir, 'Ariadne', 'Now', [fromJira()], REPOS)).toEqual({ ids: ['D21'] });
    expect(addPlanned(dir, 'Ariadne', 'Now', [fromJira({ ticket: 'ND-701' })], REPOS)).toBe('ND-701 is already in Ariadne as D21. Add as part 2?');
    expect(addPlanned(dir, 'Ariadne', 'Now', [fromJira({ ticket: 'ND-8' }), fromJira({ ticket: 'nd-8' })], REPOS)).toBe('ND-8 is ticked twice');
  });
});

describe('Add a ticket as a further part (done-when 1-3)', () => {
  const part = (over: Partial<PlannedDraft> = {}): PlannedDraft =>
    draft({ request: 'Export, API side\n\nThe endpoint', doneWhen: 'The endpoint answers', ticket: 'ND-701', repo: 'r2', ...over });
  const first = (): PlannedDraft => draft({ request: 'Export, UI side', doneWhen: 'The button works', ticket: 'ND-701' });
  const otherProject = (): void =>
    writeProject('other.json', { name: 'Other', goal: 'g', phases: [{ name: 'P', jobs: [{ id: 'B2', request: 'r', repo: 'r1', doneWhen: 'd', ticket: 'ND-7' }] }] });

  it('asks "Add as part N?" for a key already in this project, naming the first part, and writes nothing', () => {
    writeProject('ariadne.json', ariadne());
    expect(addPlanned(dir, 'Ariadne', 'Now', [first()], REPOS)).toEqual({ ids: ['D21'] });
    const before = bytes();
    expect(addPlanned(dir, 'Ariadne', 'Now', [part()], REPOS)).toBe('ND-701 is already in Ariadne as D21. Add as part 2?');
    expect(bytes()).toBe(before);
    // With a second part there, the next is part 3, and the first part is still the one named.
    expect(addPlanned(dir, 'Ariadne', 'Now', [part({ part: true })], REPOS)).toEqual({ ids: ['D22'] });
    expect(addPlanned(dir, 'Ariadne', 'Now', [part({ ticket: 'nd-701' })], REPOS)).toBe('ND-701 is already in Ariadne as D21. Add as part 3?');
  });

  it('a key in a different project is refused as today, with no "Add as part", with or without part', () => {
    writeProject('ariadne.json', ariadne());
    otherProject();
    const before = bytes();
    expect(addPlanned(dir, 'Ariadne', 'Now', [part({ ticket: 'nd-7' })], REPOS)).toBe('ND-7 is already in Other as B2');
    expect(addPlanned(dir, 'Ariadne', 'Now', [part({ ticket: 'nd-7', part: true })], REPOS)).toBe('ND-7 is already in Other as B2');
    expect(bytes()).toBe(before);
  });

  it('accepts part: true for a key this project holds, writing the ticket with its own repo, request and done when', () => {
    writeProject('ariadne.json', ariadne());
    expect(addPlanned(dir, 'Ariadne', 'Now', [first()], REPOS)).toEqual({ ids: ['D21'] });
    expect(addPlanned(dir, 'Ariadne', 'Now', [part({ part: true, dependsOn: ['D21'] })], REPOS)).toEqual({ ids: ['D22'] });
    const jobs = (raw().phases as { jobs: Record<string, unknown>[] }[])[1]?.jobs ?? [];
    expect(jobs.find((j) => j.id === 'D22')).toEqual({
      id: 'D22',
      request: 'Export, API side\n\nThe endpoint',
      repo: 'r2',
      dependsOn: ['D21'],
      doneWhen: 'The endpoint answers',
      moscow: 'should',
      ticket: 'ND-701',
    });
    // `part` is a request to add, never written.
    expect(bytes()).not.toContain('"part"');
    expect(jobs.find((j) => j.id === 'D21')).toMatchObject({ repo: 'r1', request: 'Export, UI side' });
  });

  it('refuses part: true for a key in no project, saying to add the first part without it', () => {
    writeProject('ariadne.json', ariadne());
    const before = bytes();
    expect(addPlanned(dir, 'Ariadne', 'Now', [part({ part: true })], REPOS)).toBe("ND-701 isn't in Ariadne yet: add its first part without 'Add as part'");
    expect(bytes()).toBe(before);
  });

  it('twice in one batch is "ticked twice" unless both are parts of a key the project already holds', () => {
    writeProject('ariadne.json', ariadne());
    expect(addPlanned(dir, 'Ariadne', 'Now', [part({ ticket: 'ND-8' }), part({ ticket: 'nd-8' })], REPOS)).toBe('ND-8 is ticked twice');
    expect(addPlanned(dir, 'Ariadne', 'Now', [part({ ticket: 'ND-8', part: true }), part({ ticket: 'ND-8', part: true })], REPOS)).toBe(
      "ND-8 isn't in Ariadne yet: add its first part without 'Add as part'",
    );
    expect(addPlanned(dir, 'Ariadne', 'Now', [first()], REPOS)).toEqual({ ids: ['D21'] });
    expect(addPlanned(dir, 'Ariadne', 'Now', [part({ part: true }), part({ part: true, repo: 'r1' })], REPOS)).toEqual({ ids: ['D22', 'D23'] });
    // One a part and one not is still refused: the plain one is the question.
    expect(addPlanned(dir, 'Ariadne', 'Now', [part({ part: true }), part()], REPOS)).toBe('ND-701 is already in Ariadne as D21. Add as part 4?');
  });

  it('the view shows each part as "<KEY>, part n of m", each with its own repo, request and done when', () => {
    writeProject('ariadne.json', ariadne());
    addPlanned(dir, 'Ariadne', 'Now', [first()], REPOS);
    addPlanned(dir, 'Ariadne', 'Now', [part({ part: true })], REPOS);
    const jobs = projects().view('Ariadne')?.phases[1]?.jobs ?? [];
    const one = jobs.find((j) => j.id === 'D21');
    const two = jobs.find((j) => j.id === 'D22');
    expect(one).toMatchObject({ part: { n: 1, of: 2 }, repo: 'r1', request: 'Export, UI side', doneWhen: 'The button works' });
    expect(two).toMatchObject({ part: { n: 2, of: 2 }, repo: 'r2', request: 'Export, API side\n\nThe endpoint', doneWhen: 'The endpoint answers' });
    // A ticket with one planned job has no part.
    expect('part' in (jobs.find((j) => j.id === 'D18') ?? {})).toBe(false);
  });

  it('the job started for a part is titled with its label', async () => {
    writeProject('ariadne.json', ariadne());
    addPlanned(dir, 'Ariadne', 'Now', [first()], REPOS);
    addPlanned(dir, 'Ariadne', 'Now', [part({ part: true })], REPOS);
    const calls: Parameters<AddJob>[0][] = [];
    const p = projects(async (input) => {
      calls.push(input);
      const job = createJob({ ...input, baseBranch: 'main' }, AT);
      store.saveJob(job);
      return job;
    });
    expect(await p.start('Ariadne', 'D21', false)).toBeNull();
    expect(await p.start('Ariadne', 'D22', false)).toBeNull();
    expect(calls[0]).toMatchObject({ kind: 'ticket', ticketKey: 'ND-701', title: 'ND-701, part 1 of 2 · Export, UI side' });
    expect(calls[1]).toMatchObject({ kind: 'ticket', ticketKey: 'ND-701', title: 'ND-701, part 2 of 2 · Export, API side' });
  });
});

describe('Add from Jira: what the file holds', () => {


  it("refuses a ticket that isn't a work item key when the file loads, with its reason", () => {
    const body = ariadne();
    (body.phases[1]?.jobs[0] as Record<string, unknown>).ticket = 'not a key';
    writeProject('ariadne.json', body);
    const { projects: list, errors } = readProjects(dir, REPOS);
    expect(list).toEqual([]);
    expect(errors[0]?.reason).toMatch(/"ticket" should be a work item key, like ND-123/);
  });

  it('reads a lower-case ticket in the file as its key, upper case', () => {
    const body = ariadne();
    (body.phases[1]?.jobs[0] as Record<string, unknown>).ticket = 'nd-5';
    writeProject('ariadne.json', body);
    expect(readProjects(dir, REPOS).projects[0]?.phases[1]?.jobs[0]?.ticket).toBe('ND-5');
  });
});

describe('a planned job with a ticket runs as a ticket job (check 8)', () => {
  function withTicket() {
    const body = ariadne();
    (body.phases[1]?.jobs[0] as Record<string, unknown>).ticket = 'ND-9';
    (body.phases[1]?.jobs[0] as Record<string, unknown>).request = 'Fix the export\n\nIt does nothing.';
    return body;
  }

  it('is added as kind ticket on its key, titled as a box ticket job; one without a ticket is still a build job', async () => {
    writeProject('ariadne.json', withTicket());
    const calls: Parameters<AddJob>[0][] = [];
    const p = projects(async (input) => {
      calls.push(input);
      const job = createJob({ ...input, baseBranch: 'main' }, AT);
      store.saveJob(job);
      return job;
    });
    expect(await p.start('Ariadne', 'D18', false)).toBeNull();
    expect(calls[0]).toMatchObject({ kind: 'ticket', ticketKey: 'ND-9', title: 'ND-9 · Fix the export', project: { project: 'Ariadne', plannedId: 'D18' } });
    // D19 is on the same repo: it can't start while D18's job is on it (Start's busy-repo rule), so end that job first.
    expect(await p.start('Ariadne', 'D19', false)).toMatch(/r1 already has a job on it/);
    for (const j of store.allJobs()) store.saveJob({ ...j, stage: 'done', closed: { reason: 'Nick cancelled it' } });
    expect(await p.start('Ariadne', 'D19', false)).toBeNull();
    expect(calls[1]).toMatchObject({ kind: 'build', ticketKey: null });
    expect(calls[1]?.title).toBeUndefined();
  });

  it('keep going starts it the same way', async () => {
    const body = withTicket();
    // Phase Old done by hand, so keep going's first pick on r1 is D18.
    for (const j of body.phases[0]?.jobs ?? []) (j as Record<string, unknown>).done = 'by hand';
    writeProject('ariadne.json', body);
    const calls: Parameters<AddJob>[0][] = [];
    const p = projects(async (input) => {
      calls.push(input);
      const job = createJob({ ...input, baseBranch: 'main' }, AT);
      store.saveJob(job);
      return job;
    });
    store.setKeepGoing('Ariadne', true, AT);
    await p.tick();
    expect(calls.find((c) => c.project?.plannedId === 'D18')).toMatchObject({ kind: 'ticket', ticketKey: 'ND-9' });
  });

  it('on start proposes the same claim read and Jira cards as a job started from the box on that ticket', async () => {
    writeProject('ariadne.json', withTicket());
    let added: Job | null = null;
    const p = projects(async (input) => {
      added = createJob({ ...input, baseBranch: 'main' }, AT);
      store.saveJob(added);
      return added;
    });
    await p.start('Ariadne', 'D18', false);
    if (!added) throw new Error('no job added');
    const box = jobFromBox('ND-9 fix the export', REPOS, 'C:/r/r1', { id: () => 'job-box' });
    if (typeof box === 'string' || 'ask' in box) throw new Error('the box made no job');
    const fromBox = createJob({ ...box, baseBranch: 'main' }, AT);

    const planned = transition(added, { type: 'SlotGranted' }, AT);
    const boxed = transition(fromBox, { type: 'SlotGranted' }, AT);
    expect(planned.rejected).toBeNull();
    expect(planned.effects.filter((e) => e.type === 'ProposeJira')).toEqual([{ type: 'ProposeJira', moment: 'claim' }]);
    expect(planned.effects.filter((e) => e.type === 'ProposeJira')).toEqual(boxed.effects.filter((e) => e.type === 'ProposeJira'));
    const writes = (j: Job) => j.jiraWrites.map(({ id, ticket, kind, value, state }) => ({ id, ticket, kind, value, state }));
    expect(writes(planned.job)).toEqual(writes(boxed.job));
    expect(writes(planned.job)).toEqual([{ id: expect.any(String), ticket: 'ND-9', kind: 'read', value: 'claim', state: 'writing' }]);
  });
});

describe('an old project file (check 11)', () => {
  it('loads into the same view as before: no ticket, no search', () => {
    writeProject('ariadne.json', ariadne());
    const view = projects().view('Ariadne');
    expect(view && 'search' in view).toBe(false);
    for (const j of view?.phases.flatMap((p) => p.jobs) ?? []) expect('ticket' in j).toBe(false);
    const resolved = readProjects(dir, REPOS).projects[0];
    expect(resolved && 'search' in resolved).toBe(false);
    for (const j of resolved?.phases.flatMap((p) => p.jobs) ?? []) expect('ticket' in j).toBe(false);
  });

  it('a move or an add on it writes no ticket or search key that was not there', () => {
    writeProject('ariadne.json', ariadne());
    expect(projects().move('Ariadne', 'D19', { rate: 'could' }, false)).toBeNull();
    expect(addPlanned(dir, 'Ariadne', 'Now', [draft()], REPOS)).toEqual({ ids: ['D21'] });
    const text = bytes();
    expect(text).not.toContain('"ticket"');
    expect(text).not.toContain('"search"');
  });
});

describe('a kept search in the project file', () => {
  it('is kept and dropped, every other part of the file as written', () => {
    writeProject('ariadne.json', ariadne());
    const before = raw();
    expect(setSearch(dir, 'Ariadne', { name: 'Feedback for me', jql: 'labels = x' }, REPOS)).toBeNull();
    expect(raw().search).toEqual({ name: 'Feedback for me', jql: 'labels = x' });
    expect(projects().view('Ariadne')?.search).toEqual({ name: 'Feedback for me', jql: 'labels = x' });
    expect(setSearch(dir, 'Ariadne', null, REPOS)).toBeNull();
    expect(raw()).toEqual(before);
  });

  it('refuses a search that is not a name and a JQL when the file loads', () => {
    writeProject('ariadne.json', { ...ariadne(), search: { name: 'x' } });
    expect(readProjects(dir, REPOS).errors[0]?.reason).toMatch(/"search" should be \{ "name", "jql" \}/);
  });
});
