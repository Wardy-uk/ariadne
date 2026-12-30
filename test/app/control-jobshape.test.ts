// Add a job's and an edit's shape checks, as ctl (item-add, item-edit) and the plan_add_item and plan_edit_item tools reach
// them: a request naming several parts, or asking for more than the size rule allows, comes back as a warning with an offer
// to split it and is added once confirmed; the escape-hatch wording with no follow-up is refused even when confirmed; a
// single part within the size rule has no warning; a running job is never touched; the over-size note shows in the views.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { control } from '../../src/control.js';
import { createJob } from '../../src/core/job.js';
import type { Exec } from '../../src/runner/exec.js';
import { Projects } from '../../src/runner/projects.js';
import type { Runner } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';
import { TOOLS } from '../../src/mcp.js';

const AT = '2026-12-27T10:00:00.000Z';
const NAME = 'Shape';
let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-control-shape-'));
  store = new Store(join(dir, 'jobs.sqlite'));
  mkdirSync(join(dir, 'projects'));
  writeFileSync(
    join(dir, 'projects', 'p.json'),
    JSON.stringify({ name: NAME, goal: 'g', phases: [{ name: 'One', jobs: [{ id: 'D1', request: 'Do one', repo: 'r1', doneWhen: 'x' }, { id: 'D2', request: 'Do two', repo: 'r1', doneWhen: 'x' }] }] }),
  );
  writeFileSync(join(dir, 'repos.json'), JSON.stringify({ 'C:/r/r1': { name: 'r1' } }));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const remotes: Exec = async () => ({ code: 0, stdout: '', stderr: '' });

function ctl() {
  let made = 0;
  const projects = new Projects({
    dataDir: dir,
    store,
    add: async (input) => {
      const job = createJob({ ...input, baseBranch: 'main' }, AT);
      store.saveJob(job);
      return job;
    },
    repos: () => [{ name: 'r1', path: 'C:/r/r1' }],
    newId: () => `job-s${++made}`,
    now: () => new Date(AT),
  });
  return { projects, run: control({} as Runner, store, () => {}, undefined, projects, undefined, undefined, undefined, { dataDir: dir, exec: remotes }) };
}

const file = (): { phases: { jobs: Record<string, unknown>[] }[] } => JSON.parse(readFileSync(join(dir, 'projects', 'p.json'), 'utf8'));
const jobsCount = (): number => file().phases[0]?.jobs.length ?? 0;
const add = (request: string, extra = ''): string => `item-add ${JSON.stringify({ project: NAME, request, repo: 'r1', doneWhen: 'it works' })}`.replace(/}$/, `${extra}}`);

const MANY = 'Part 1: the parser. Part 2: the board line. Part 3: the docs.';

describe('item-add', () => {
  it('a request naming several parts returns a warning with a split offer, writes nothing, and is added once confirmed', async () => {
    const { run } = ctl();
    const said = await run(add(MANY));
    expect(said).toMatch(/^The job: Warning: it names 3 parts/);
    expect(said).toMatch(/split it into 3 jobs, one per part, each depending on the one before/);
    expect(jobsCount()).toBe(2);
    expect(await run(add(MANY, ',"confirmed":true'))).toMatch(/^added D3 to Shape \(One\)/);
    expect(jobsCount()).toBe(3);
  });

  it('a request asking for more than the size rule allows is warned the same way', async () => {
    const { run } = ctl();
    expect(await run(add('Rewrite about 900 lines of the board'))).toMatch(/Warning: it asks for about 900 lines/);
    expect(jobsCount()).toBe(2);
  });

  it('the stop-at-a-boundary escape hatch with no follow-up is refused, confirmed or not; with a follow-up named it is added', async () => {
    const { projects, run } = ctl();
    const hatch = 'Build the screen. If it cannot fit, stop at a clean part boundary.';
    expect(await run(add(hatch))).toMatch(/names no follow-up job for the remainder/);
    expect(await run(add(hatch, ',"confirmed":true'))).toMatch(/names no follow-up job/);
    expect(jobsCount()).toBe(2);
    const named = `${hatch} The remainder goes to a follow-up job.`;
    expect(await run(add(named))).toMatch(/^added D3/);
    expect(projects.view(NAME)?.phases[0]?.jobs.find((j) => j.id === 'D3')?.request).toBe(named);
  });

  it('a single part within the size rule is added with no warning', async () => {
    const { run } = ctl();
    expect(await run(add('Add one check to the board'))).toMatch(/^added D3/);
  });
});

describe('item-edit', () => {
  it('a new request naming several parts is warned and unchanged until confirmed; a refused escape hatch stays refused', async () => {
    const { run } = ctl();
    const edit = (request: string, confirmed = false): string => `item-edit ${JSON.stringify({ project: NAME, item: 'D2', request, ...(confirmed ? { confirmed } : {}) })}`;
    expect(await run(edit(MANY))).toMatch(/^D2: Warning: it names 3 parts/);
    expect(file().phases[0]?.jobs[1]?.request).toBe('Do two');
    expect(await run(edit(MANY, true))).toBe('edited D2');
    expect(file().phases[0]?.jobs[1]?.request).toBe(MANY);
    expect(await run(edit('If you cannot fit, stop.', true))).toMatch(/^D2: The request lets the agent stop/);
    expect(file().phases[0]?.jobs[1]?.request).toBe(MANY);
    // A change that leaves the request alone is not checked.
    expect(await run(`item-edit {"project":"${NAME}","item":"D2","doneWhen":"better"}`)).toBe('edited D2');
  });

  it('a running job is never edited, whatever the request', async () => {
    const { run } = ctl();
    store.saveJob(createJob({ id: 'job-r', request: 'Do one', kind: 'build', repoPath: 'C:/r/r1', baseBranch: 'main', project: { project: NAME, plannedId: 'D1' } }, AT));
    expect(await run(`item-edit {"project":"${NAME}","item":"D1","request":"Part 1 and Part 2","confirmed":true}`)).toMatch(/D1 is running: it can't be edited/);
    expect(file().phases[0]?.jobs[0]?.request).toBe('Do one');
  });
});

describe('the plan tools', () => {
  const line = (name: string, args: Record<string, unknown>): string => {
    const tool = TOOLS.find((t) => t.name === name);
    const made = tool?.line(args);
    return typeof made === 'string' ? made : JSON.stringify(made);
  };

  it('plan_add_item and plan_edit_item pass confirmed through to the same verbs, and say so in their descriptions', () => {
    expect(line('plan_add_item', { project: NAME, request: 'r', repo: 'r1', doneWhen: 'd', confirmed: true })).toMatch(/^item-add .*"confirmed":true/);
    expect(line('plan_edit_item', { project: NAME, item: 'D2', request: 'r', confirmed: true })).toMatch(/^item-edit .*"confirmed":true/);
    for (const name of ['plan_add_item', 'plan_edit_item']) {
      const d = TOOLS.find((t) => t.name === name)?.description ?? '';
      expect(d).toMatch(/several parts/);
      expect(d).toMatch(/confirmed true/);
      expect(d).toMatch(/follow-up job is refused/);
    }
  });
});

describe('the over-size note in the project and job views', () => {
  it('a planned row and ctl jobs show it for a job carried on past a limit at the build, and none for another', async () => {
    const { projects, run } = ctl();
    const over = { at: AT, by: 'you', after: 'build' as const, breaches: [{ limit: 'files' as const, measure: 14, max: 12, paths: [] }] };
    store.saveJob({ ...createJob({ id: 'job-o', request: 'Do one', kind: 'build', repoPath: 'C:/r/r1', baseBranch: 'main', project: { project: NAME, plannedId: 'D1' } }, AT), sizeOverrides: [over] });
    const rows = projects.view(NAME)?.phases[0]?.jobs;
    expect(rows?.find((j) => j.id === 'D1')?.oversize).toBe('Over the size rule at review: 14 files (limit 12)');
    expect(rows?.find((j) => j.id === 'D2')).not.toHaveProperty('oversize');
    expect(await run('jobs')).toMatch(/Over the size rule at review: 14 files \(limit 12\)/);
    expect(await run(`project ${NAME}`)).toMatch(/Over the size rule at review: 14 files/);
  });
});
