import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { control } from '../../src/control.js';
import { createJob } from '../../src/core/job.js';
import { Projects } from '../../src/runner/projects.js';
import type { Runner } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';

let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-control-'));
  store = new Store(join(dir, 'jobs.sqlite'));
  mkdirSync(join(dir, 'projects'));
  writeFileSync(
    join(dir, 'projects', 'p.json'),
    JSON.stringify({
      name: 'Projects in ARIADNE',
      goal: 'Prove projects',
      phases: [
        { name: 'One', jobs: [{ id: 'A', request: 'Do A', repo: 'r1', doneWhen: 'x' }, { id: 'C', request: 'Do C', repo: 'r2', doneWhen: 'x' }] },
        { name: 'Two', jobs: [{ id: 'B', request: 'Do B', repo: 'r1', dependsOn: ['A'], doneWhen: 'x' }] },
      ],
    }),
  );
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function ctl() {
  const projects = new Projects({
    dataDir: dir,
    store,
    add: async (input) => {
      const job = createJob({ ...input, baseBranch: 'main' }, '2026-12-12T10:00:00.000Z');
      store.saveJob(job);
      return job;
    },
    repos: () => [
      { name: 'r1', path: 'C:/r/r1' },
      { name: 'r2', path: 'C:/r/r2' },
    ],
    newId: () => 'job-a1',
  });
  return { projects, run: control({} as Runner, store, () => {}, undefined, projects) };
}

describe('ctl project', () => {
  it("lists a project's planned jobs by phase with state and job id, the progress and the switch; the name may have spaces", async () => {
    const { projects, run } = ctl();
    await projects.start('Projects in ARIADNE', 'A', false);
    const out = await run('project projects in ariadne');
    expect(out).toContain('One: 1 planned · 1 running · 0 merged');
    expect(out).toMatch(/A {2}running {2}job-a1/);
    expect(out).toMatch(/C {2}offered {2}no job/);
    expect(out).toMatch(/B {2}waiting {2}no job {2}r1 {2}waits on A/);
    expect(out).toContain('keep going: off');
  });

  it('says so for an unknown name, and lists the projects with no name', async () => {
    const { run } = ctl();
    expect(await run('project Nope')).toBe('no project called Nope');
    expect(await run('project')).toMatch(/^Projects in ARIADNE {2}keep going off {2}One: 2 planned/);
  });

  it("can't turn keep going on", async () => {
    const { run } = ctl();
    await run('project Projects in ARIADNE keep-going on');
    await run('keep-going Projects in ARIADNE');
    expect(store.keepGoing('Projects in ARIADNE')).toBe(false);
  });
});
