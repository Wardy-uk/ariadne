// The control verbs for the backlog and settings (ctl and the MCP server share them): add and edit an item through Add
// a job's checks, reorder, skip, keep going, Start and Start again, and the repos.json and feedback.json edits, each
// file backed up before it changes. Run against a real Projects and store, as the window's buttons are.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { control } from '../../src/control.js';
import { createJob } from '../../src/core/job.js';
import type { Exec } from '../../src/runner/exec.js';
import { Projects } from '../../src/runner/projects.js';
import type { Runner } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';

const AT = '2026-12-12T10:00:00.000Z';
const NAME = 'Projects in ARIADNE';
let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-control-backlog-'));
  store = new Store(join(dir, 'jobs.sqlite'));
  mkdirSync(join(dir, 'projects'));
  writeFileSync(
    join(dir, 'projects', 'p.json'),
    JSON.stringify({
      name: NAME,
      goal: 'Prove projects',
      phases: [
        { name: 'One', jobs: [{ id: 'D1', request: 'Do one', repo: 'r1', doneWhen: 'x', moscow: 'must' }, { id: 'D2', request: 'Do two', repo: 'r2', doneWhen: 'x' }, { id: 'D3', request: 'Do three', repo: 'r1', dependsOn: ['D1'], doneWhen: 'x' }] },
      ],
    }),
  );
  writeFileSync(join(dir, 'repos.json'), JSON.stringify({ 'C:/r/r1': { name: 'r1' }, 'C:/r/r2': { name: 'r2' } }));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const remotes: Exec = async (_file, args) => ({ code: 0, stdout: args.includes('remote') ? 'origin\ngithub\n' : '', stderr: '' });

function ctl() {
  let made = 0;
  let changes = 0;
  const projects = new Projects({
    dataDir: dir,
    store,
    add: async (input) => {
      const job = createJob({ ...input, baseBranch: 'main' }, AT);
      store.saveJob(job);
      return job;
    },
    repos: () => [
      { name: 'r1', path: 'C:/r/r1' },
      { name: 'r2', path: 'C:/r/r2' },
    ],
    newId: () => `job-a${++made}`,
    now: () => new Date(AT),
    // The window redraws on this: AppState.projects is projects.views().
    onChange: () => changes++,
  });
  const run = control({} as Runner, store, () => {}, undefined, projects, undefined, undefined, undefined, { dataDir: dir, exec: remotes });
  return { projects, run, changes: () => changes };
}

const backups = (kind: string): string[] => (existsSync(join(dir, 'backups', kind)) ? readdirSync(join(dir, 'backups', kind)) : []);
const file = (): { phases: { jobs: Record<string, unknown>[] }[] } => JSON.parse(readFileSync(join(dir, 'projects', 'p.json'), 'utf8'));
const ids = (projects: Projects): string[] => projects.view(NAME)?.phases[0]?.jobs.map((j) => j.id) ?? [];

describe('keep going, skip and reorder', () => {
  it("keep-going sets the project's switch, as the window's does, and the window's view shows it", async () => {
    const { projects, run, changes } = ctl();
    expect(await run(`keep-going ${NAME} off`)).toBe(`keep going off for ${NAME}`);
    expect(projects.views().projects[0]?.keepGoing).toBe(false);
    expect(await run(`keep-going ${NAME.toLowerCase()} on`)).toBe(`keep going on for ${NAME}`);
    expect(store.keepGoing(NAME)).toBe(true);
    expect(projects.views().projects[0]?.keepGoing).toBe(true);
    expect(changes()).toBeGreaterThan(0);
    expect(await run('keep-going Nope on')).toBe('no project called Nope');
    expect(await run(`keep-going ${NAME}`)).toBe('usage: keep-going <project> on|off');
  });

  it("skip hides an offer for 24 hours, as the window's Skip, and the view marks it skipped", async () => {
    const { projects, run } = ctl();
    expect(await run(`skip ${NAME} D2`)).toBe('skipped D2 for 24 hours');
    expect(projects.view(NAME)?.phases[0]?.jobs.find((j) => j.id === 'D2')?.skipped).toBe(true);
    expect(await run(`skip ${NAME} Z9`)).toBe(`${NAME} has no planned job Z9`);
    expect(await run('skip')).toBe('usage: skip <project> <item>');
  });

  it("item-move moves an item one place, as ▲ / ▼, written to the file (backed up first), and the view's order follows", async () => {
    const { projects, run } = ctl();
    expect(ids(projects)).toEqual(['D1', 'D2', 'D3']);
    expect(await run(`item-move {"project":"${NAME}","item":"D2","step":"down"}`)).toBe('moved D2');
    expect(ids(projects)).toEqual(['D1', 'D3', 'D2']);
    expect(backups('projects')).toHaveLength(1);
    // The same refusal the window's drop gives: D3 can't go before D1, which it depends on. Nothing is written.
    expect(await run(`item-move {"project":"${NAME}","item":"D3","to":{"phase":"One","moscow":"must","before":"D1"}}`)).toMatch(/D3 needs D1/);
    expect(ids(projects)).toEqual(['D1', 'D3', 'D2']);
    expect(backups('projects')).toHaveLength(1);
    expect(await run(`item-move {"project":"${NAME}","item":"D2"}`)).toMatch(/^item-move needs "step"/);
  });
});

describe('add and edit an item', () => {
  it("item-add goes through Add a job's checks into the current phase, offered and never started, with a backup", async () => {
    const { projects, run } = ctl();
    const out = await run(`item-add {"project":"${NAME}","request":"Add  the thing\\nwith two lines","repo":"r2","doneWhen":"it is there","moscow":"could"}`);
    expect(out).toMatch(/^added D4 to Projects in ARIADNE \(One\): it is offered, not started$/);
    const added = file().phases[0]?.jobs.find((j) => j.id === 'D4');
    // The request is kept as typed: its spacing and line break.
    expect(added).toMatchObject({ request: 'Add  the thing\nwith two lines', repo: 'r2', doneWhen: 'it is there', moscow: 'could' });
    expect(projects.view(NAME)?.phases[0]?.jobs.find((j) => j.id === 'D4')?.state).toBe('offered');
    expect(store.allJobs()).toEqual([]);
    expect(backups('projects')).toHaveLength(1);
    expect(readFileSync(join(dir, 'backups', 'projects', backups('projects')[0] as string), 'utf8')).not.toContain('D4');
  });

  it("item-add refuses what Add a job refuses, writing nothing: an unknown repo, no done when, a ticket already planned", async () => {
    const { run } = ctl();
    const before = readFileSync(join(dir, 'projects', 'p.json'), 'utf8');
    expect(await run(`item-add {"project":"${NAME}","request":"x","repo":"nowhere","doneWhen":"y"}`)).toMatch(/no repo called nowhere/);
    expect(await run(`item-add {"project":"${NAME}","request":"x","repo":"r1","doneWhen":"  "}`)).toBe('The job: write what done looks like');
    expect(await run(`item-add {"project":"${NAME}","request":"x","repo":"r1"}`)).toMatch(/^item-add needs/);
    expect(await run(`item-add {"project":"${NAME}","request":"x","repo":"r1","doneWhen":"y","ticket":"ND-5"}`)).toMatch(/^added D4/);
    expect(await run(`item-add {"project":"${NAME}","request":"x","repo":"r2","doneWhen":"y","ticket":"ND-5"}`)).toMatch(/ND-5 is already in Projects in ARIADNE as D4/);
    expect(await run('item-add not json')).toMatch(/that isn't JSON/);
    expect(readFileSync(join(dir, 'projects', 'p.json'), 'utf8')).not.toBe(before);
    expect(file().phases[0]?.jobs).toHaveLength(4);
  });

  it("item-edit changes an item's request, done when and dependencies, with a backup; its rating is the rating button's move", async () => {
    const { projects, run } = ctl();
    expect(await run(`item-edit {"project":"${NAME}","item":"D2","request":"Do two, better","doneWhen":"better","dependsOn":["D1"]}`)).toBe('edited D2');
    expect(file().phases[0]?.jobs.find((j) => j.id === 'D2')).toMatchObject({ request: 'Do two, better', doneWhen: 'better', dependsOn: ['D1'] });
    expect(backups('projects')).toHaveLength(1);
    expect(await run(`item-edit {"project":"${NAME}","item":"D2","moscow":"must"}`)).toBe('edited D2');
    expect(projects.view(NAME)?.phases[0]?.jobs.find((j) => j.id === 'D2')?.moscow).toBe('must');
  });

  it('item-edit refuses a loop, an unknown item, one placed later, a blank request and a running item, writing nothing', async () => {
    const { run } = ctl();
    const before = readFileSync(join(dir, 'projects', 'p.json'), 'utf8');
    expect(await run(`item-edit {"project":"${NAME}","item":"D1","dependsOn":["D3"]}`)).toMatch(/loop/);
    expect(await run(`item-edit {"project":"${NAME}","item":"D2","dependsOn":["Z9"]}`)).toMatch(/depends on Z9, which isn't in this project/);
    expect(await run(`item-edit {"project":"${NAME}","item":"D1","dependsOn":["D2"]}`)).toMatch(/comes after it in the plan/);
    expect(await run(`item-edit {"project":"${NAME}","item":"D1","request":"  "}`)).toBe('D1: write its request');
    expect(await run(`item-edit {"project":"${NAME}","item":"D1"}`)).toMatch(/give at least one/);
    store.saveJob(createJob({ id: 'job-r', request: 'Do one', kind: 'build', repoPath: 'C:/r/r1', baseBranch: 'main', project: { project: NAME, plannedId: 'D1' } }, AT));
    expect(await run(`item-edit {"project":"${NAME}","item":"D1","request":"other"}`)).toMatch(/D1 is running: it can't be edited/);
    expect(readFileSync(join(dir, 'projects', 'p.json'), 'utf8')).toBe(before);
    expect(backups('projects')).toEqual([]);
  });
});

describe('Start and Start again', () => {
  it("start is the window's Start (Projects.startRequest): it adds the job, and once that job ended it starts again", async () => {
    const { projects, run } = ctl();
    expect(await run(`start ${NAME} D2`)).toBe(`started D2 of ${NAME}: its job is added and runs on its own`);
    const first = store.allJobs()[0];
    expect(first).toMatchObject({ repoPath: 'C:/r/r2', project: { project: NAME, plannedId: 'D2' } });
    expect(await run(`start ${NAME} D2`)).toBe(`D2 is already running as ${first?.id}`);
    // Ended (cancelled): Start again, as the window's Start again is the same call.
    store.saveJob({ ...first!, stage: 'done', closed: { reason: 'cancelled by Nick' } });
    expect(projects.view(NAME)?.phases[0]?.jobs.find((j) => j.id === 'D2')?.state).toBe('ended');
    expect(await run(`start ${NAME} D2`)).toBe(`started D2 of ${NAME}: its job is added and runs on its own`);
    expect(store.allJobs().filter((j) => j.project?.plannedId === 'D2')).toHaveLength(2);
  });
});

describe('repos.json and feedback.json', () => {
  it('config reads them with key-like fields left out; repo-set changes one checked field, backed up first', async () => {
    const { run } = ctl();
    writeFileSync(join(dir, 'repos.json'), JSON.stringify({ 'C:/r/r1': { name: 'r1', apiToken: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' }, 'C:/r/r2': { name: 'r2' } }));
    const read = await run('config repos');
    expect(read).toContain('"r1"');
    expect(read).not.toContain('apiToken');
    expect(read).not.toContain('ghp_');
    expect(await run('repo-set {"repo":"r2","field":"trunk","value":"live"}')).toBe('set trunk of r2 (the old repos.json is kept in backups)');
    const all = JSON.parse(readFileSync(join(dir, 'repos.json'), 'utf8'));
    expect(all['C:/r/r2']).toEqual({ name: 'r2', trunk: 'live' });
    expect(all['C:/r/r1'].apiToken).toBeDefined(); // every other entry and field as it was
    expect(backups('repos')).toHaveLength(1);
  });

  it('repo-set refuses, writing nothing: a bad value, an unknown field, a key-like field, a mirror the checkout lacks, a taken name', async () => {
    const { run } = ctl();
    const before = readFileSync(join(dir, 'repos.json'), 'utf8');
    expect(await run('repo-set {"repo":"r1","field":"deployAfterMerge","value":"sometimes"}')).toMatch(/must be "auto", "card" or "off"/);
    expect(await run('repo-set {"repo":"r1","field":"colour","value":"red"}')).toMatch(/isn't a repo setting/);
    expect(await run('repo-set {"repo":"r1","field":"token","value":"x"}')).toMatch(/holds no keys/);
    expect(await run('repo-set {"repo":"r1","field":"mirrors","value":["nowhere"]}')).toMatch(/has no remote called "nowhere"/);
    expect(await run('repo-set {"repo":"r1","field":"name","value":"r2"}')).toBe('another repo is already called r2');
    expect(await run('repo-set {"repo":"zz","field":"trunk","value":"x"}')).toBe('no repo called zz in repos.json');
    expect(readFileSync(join(dir, 'repos.json'), 'utf8')).toBe(before);
    expect(backups('repos')).toEqual([]);
    expect(await run('repo-set {"repo":"r1","field":"mirrors","value":["github"]}')).toMatch(/^set mirrors/);
  });

  it('feedback-set starts from the built-in settings, is checked as the app reads it, and keeps a backup of the file', async () => {
    const { run } = ctl();
    expect(await run('config feedback')).toBe('there is no feedback.json: the built-in settings apply');
    expect(await run('feedback-set {"field":"space","value":"not a key"}')).toMatch(/needs "space"/);
    expect(existsSync(join(dir, 'feedback.json'))).toBe(false);
    expect(await run('feedback-set {"field":"issueType","value":"Bug"}')).toMatch(/^set issueType/);
    expect(JSON.parse(readFileSync(join(dir, 'feedback.json'), 'utf8')).issueType).toBe('Bug');
    expect(backups('feedback')).toEqual([]); // there was no file to keep
    expect(await run('feedback-set {"field":"issueType","value":"Task"}')).toMatch(/^set issueType/);
    expect(backups('feedback')).toHaveLength(1);
    expect(await run('feedback-set {"field":"password","value":"x"}')).toMatch(/isn't a feedback.json setting/);
  });
});

describe('a read never presses', () => {
  it('findings needs its choice: alone it presses nothing and says how to read them', async () => {
    const sent: unknown[] = [];
    const run = control({ dispatch: (_id: string, e: unknown) => (sent.push(e), null) } as unknown as Runner, store, () => {});
    expect(await run('findings job-1')).toBe('usage: findings <job> fix-again|open-pr-anyway (to read them: file <job> findings)');
    expect(await run('pr-found job-1')).toBe('usage: pr-found <job> carry-on|start-again');
    expect(sent).toEqual([]);
    expect(await run('findings job-1 fix-again')).toBe('ok');
    expect(sent).toEqual([{ type: 'FindingsDecision', choice: 'fix-again' }]);
  });
});
