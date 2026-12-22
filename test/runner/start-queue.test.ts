// Start on a busy repo queues the job (21 Dec 2026): a stored request that runs when the repo frees, whatever keep
// going's switch says. One job per repo stays true: a queued start holds nothing, runs nothing and costs nothing.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Job, createJob, waitsOnYou } from '../../src/core/job.js';
import { boardOf } from '../../src/app/board.js';
import { type AddJob, type KnownRepoName, Projects } from '../../src/runner/projects.js';
import { Store } from '../../src/store/store.js';

const R1 = 'C:/r/r1';
const R2 = 'C:/r/r2';
const REPOS = [
  { name: 'r1', path: R1 },
  { name: 'r2', path: R2 },
];
let dir: string;
let store: Store;
let ids = 0;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-start-queue-'));
  store = new Store(join(dir, 'jobs.sqlite'));
  ids = 0;
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

type Body = { name: string; goal: string; phases: { name: string; jobs: object[] }[] };
/** Phase One: A (should, r1), M (must, r1), X (r2), W (won't, r1). Phase Two: B (r1, needs A). */
function body(over: { jobs?: (j: object[]) => object[]; two?: object[] } = {}): Body {
  const one = [
    { id: 'A', request: 'Do A', repo: 'r1', doneWhen: 'A is done' },
    { id: 'M', request: 'Do M', repo: 'r1', doneWhen: 'M is done', moscow: 'must' },
    { id: 'X', request: 'Do X', repo: 'r2', doneWhen: 'X is done' },
    { id: 'W', request: 'Do W', repo: 'r1', doneWhen: 'W is done', moscow: 'wont' },
  ];
  return {
    name: 'Test',
    goal: 'Prove the queue',
    phases: [
      { name: 'One', jobs: over.jobs ? over.jobs(one) : one },
      { name: 'Two', jobs: over.two ?? [{ id: 'B', request: 'Do B', repo: 'r1', dependsOn: ['A'], doneWhen: 'B is done' }] },
    ],
  };
}
function writeProject(b: Body | string): void {
  mkdirSync(join(dir, 'projects'), { recursive: true });
  writeFileSync(join(dir, 'projects', 'test.json'), typeof b === 'string' ? b : JSON.stringify(b));
}

function fakeAdd(opts: { hold?: boolean } = {}) {
  const calls: Parameters<AddJob>[0][] = [];
  const waiting: (() => void)[] = [];
  const add: AddJob = async (input) => {
    calls.push(input);
    if (opts.hold) await new Promise<void>((r) => waiting.push(r));
    const job = createJob({ ...input, baseBranch: 'main' }, new Date().toISOString());
    store.saveJob(job);
    return job;
  };
  return { add, calls, release: () => waiting.splice(0).forEach((r) => r()) };
}

interface Rig {
  held?: () => boolean;
  repos?: () => KnownRepoName[];
  log?: (line: string) => void;
  store?: Store;
}
function projects(add: AddJob, rig: Rig = {}): Projects {
  return new Projects({
    dataDir: dir,
    store: rig.store ?? store,
    add,
    repos: rig.repos ?? (() => REPOS),
    now: () => new Date('2026-12-21T10:00:00Z'),
    newId: () => `job-${++ids}`,
    ...(rig.held ? { held: rig.held } : {}),
    ...(rig.log ? { log: rig.log } : {}),
  });
}

/** A job started in the box on a repo, in the given stage: what holds it. */
function holder(id: string, repoPath = R1, stage: Job['stage'] = 'building'): Job {
  const job = { ...createJob({ id, request: 'a job started in the box', kind: 'build', repoPath, baseBranch: 'main' }, '2026-12-21T09:00:00.000Z'), stage, closed: null };
  store.saveJob(job);
  return job;
}
const finish = (job: Job): void => store.saveJob({ ...job, stage: 'done', closed: null, prUrl: 'https://x/pr/1' });
const close = (job: Job): void => store.saveJob({ ...job, stage: 'done', closed: { reason: 'Nick cancelled it' } });
const jobOf = (plannedId: string): Job => {
  const job = store.allJobs().find((j) => j.project?.plannedId === plannedId);
  if (!job) throw new Error(`no job for ${plannedId}`);
  return job;
};
const started = (calls: { project?: { plannedId: string } | null }[]): string[] => calls.map((c) => c.project?.plannedId ?? '?');
const queued = (): string[] => store.queuedStarts().map((e) => e.plannedId);
const flush = async (): Promise<void> => {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
};
const row = (p: Projects, id: string) => p.view('Test')!.phases.flatMap((ph) => ph.jobs).find((j) => j.id === id)!;

describe('Start on a busy repo', () => {
  it('queues it: no refusal, one stored request with its time and anyway, no job, and its row says what it waits behind', async () => {
    writeProject(body());
    const { add, calls } = fakeAdd();
    const p = projects(add);
    holder('job-holder');
    expect(await p.start('Test', 'A', false)).toBeNull();
    expect(calls).toEqual([]);
    expect(store.allJobs().map((j) => j.id)).toEqual(['job-holder']);
    expect(store.queuedStarts()).toEqual([{ project: 'Test', plannedId: 'A', anyway: false, at: '2026-12-21T10:00:00.000Z', wont: false, position: 0 }]);
    expect(row(p, 'A').queued).toEqual({ behind: 'job-holder', anyway: false, place: 1, line: 'Waiting for r1 (behind job-holder)' });
    expect(row(p, 'A').state).toBe('offered');
    // The answer says queued, with the job it waits behind.
    expect(await p.startRequest('Test', 'M', false)).toEqual({ queued: true, behind: 'job-holder' });
  });

  it('queues behind a start still in flight, naming it', async () => {
    writeProject(body());
    const { add, calls, release } = fakeAdd({ hold: true });
    const p = projects(add);
    const first = p.start('Test', 'M', false);
    await flush();
    expect(started(calls)).toEqual(['M']);
    expect(await p.startRequest('Test', 'A', false)).toEqual({ queued: true, behind: 'Test/M, starting' });
    expect(started(calls)).toEqual(['M']);
    release();
    expect(await first).toBeNull();
    expect(queued()).toEqual(['A']);
  });

  it('on a free repo starts exactly as before and records nothing in the queue', async () => {
    writeProject(body());
    const { add, calls } = fakeAdd();
    const p = projects(add);
    expect(await p.start('Test', 'A', false)).toBeNull();
    expect(calls).toEqual([
      { id: 'job-1', request: 'Do A\n\nDone when: A is done', kind: 'build', ticketKey: null, repoPath: R1, project: { project: 'Test', plannedId: 'A' } },
    ]);
    expect(store.queuedStarts()).toEqual([]);
    expect(await p.startRequest('Test', 'X', false)).toEqual({ started: true });
  });

  it("still refuses what waiting can't cure, queues nothing, and never answers \"already has a job on it\"", async () => {
    writeProject(
      body({
        jobs: (j) => [
          ...j,
          { id: 'D', request: 'Do D', repo: 'r1', doneWhen: 'D', done: 'did it by hand' },
          { id: 'E', request: 'Do E', repo: 'r9', doneWhen: 'E' },
          { id: 'N', request: 'Add r5', repo: 'r5', kind: 'add-repo', cloneUrl: 'https://example.test/r5.git', doneWhen: 'added' },
          { id: 'F', request: 'Do F', repo: 'r5', doneWhen: 'F' },
        ],
      }),
    );
    const { add, calls, release } = fakeAdd({ hold: true });
    const p = projects(add);
    const h = holder('job-holder'); // r1 is busy throughout: none of these may queue
    holder('job-r2', R2);
    // Running and merged: started jobs, on r2 so no busy-repo refusal is in the way of the right one.
    expect(await p.start('Nope', 'A', false)).toBe('no project called Nope');
    expect(await p.start('Test', 'Z', false)).toBe('Test has no planned job Z');
    expect(await p.start('Test', 'D', false)).toMatch(/D was done outside the project/);
    expect(await p.start('Test', 'E', false)).toMatch(/E can't start: no repo called r9/);
    expect(await p.start('Test', 'N', false)).toMatch(/N is Add a repo: add r5 with Add a repo/);
    expect(await p.start('Test', 'F', true)).toMatch(/F can't start until r5 is added/);
    expect(queued()).toEqual([]);

    // Already starting (in flight) and already running / merged.
    const x = p.start('Test', 'X', false); // r2 is held by job-r2: queued, not refused
    await flush();
    expect(queued()).toEqual(['X']);
    store.unqueueStart('Test', 'X');
    close(holder('job-r2', R2, 'done'));
    const flying = p.start('Test', 'X', false);
    await flush();
    expect(await p.start('Test', 'X', false)).toBe('X is already starting');
    release();
    expect(await flying).toBeNull();
    await x;
    expect(await p.start('Test', 'X', false)).toMatch(/X is already running as job-/);
    finish(jobOf('X'));
    expect(await p.start('Test', 'X', false)).toMatch(/X has already merged/);
    expect(queued()).toEqual([]);
    for (const id of ['A', 'M', 'W', 'B', 'X']) {
      const said = await p.start('Test', id, true).catch((e: Error) => e.message);
      expect(said ?? '').not.toMatch(/already has a job on it/);
    }
    expect(calls.map((c) => c.project?.plannedId)).not.toContain('A');
    void h;
  });
});

describe('when the repo frees', () => {
  it('starts the queued job at once with keep going off, whether the holder reaches Done or is closed', async () => {
    for (const end of [finish, close]) {
      store.close();
      rmSync(join(dir, 'jobs.sqlite'), { force: true });
      store = new Store(join(dir, 'jobs.sqlite'));
      writeProject(body());
      const { add, calls } = fakeAdd();
      const p = projects(add);
      const h = holder('job-holder');
      await p.start('Test', 'A', false);
      expect(store.keepGoing('Test')).toBe(false);
      await p.tick();
      expect(calls).toEqual([]);
      end(h);
      await p.tick();
      expect(started(calls)).toEqual(['A']);
      expect(queued()).toEqual([]);
      expect(row(p, 'A').queued).toBeUndefined();
      expect(row(p, 'A').state).toBe('running');
    }
  });

  it("keep going stays as it was: with it off and an offered job nobody started, a tick adds nothing", async () => {
    writeProject(body());
    const { add, calls } = fakeAdd();
    const p = projects(add);
    await p.tick();
    expect(calls).toEqual([]);
    // Free repos and a queue with nothing in it: still nothing.
    const h = holder('job-holder');
    close(h);
    await p.tick();
    expect(calls).toEqual([]);
  });

  it('runs two queued on one repo one at a time, in working order (a Must before a Should), then the next once that one is done', async () => {
    writeProject(body());
    const { add, calls } = fakeAdd();
    const p = projects(add);
    const h = holder('job-holder');
    await p.start('Test', 'A', false); // a Should, pressed first
    await p.start('Test', 'M', false); // a Must, pressed second: runs first
    expect(queued()).toEqual(['M', 'A']);
    expect(p.queueView().map((q) => [q.plannedId, q.place])).toEqual([['M', 1], ['A', 2]]);
    close(h);
    await p.tick();
    expect(started(calls)).toEqual(['M']);
    await p.tick(); // M's job is not in Done: A waits
    expect(started(calls)).toEqual(['M']);
    expect(queued()).toEqual(['A']);
    finish(jobOf('M'));
    await p.tick();
    expect(started(calls)).toEqual(['M', 'A']);
    expect(queued()).toEqual([]);
  });

  it('starts queued jobs on different repos together, one per repo', async () => {
    writeProject(body());
    const { add, calls } = fakeAdd();
    const p = projects(add);
    const h1 = holder('job-h1');
    const h2 = holder('job-h2', R2);
    await p.start('Test', 'A', false);
    await p.start('Test', 'M', false);
    await p.start('Test', 'X', false);
    close(h1);
    close(h2);
    await p.tick();
    expect(started(calls).sort()).toEqual(['M', 'X']);
    expect(queued()).toEqual(['A']);
  });

  it('a start in flight is not overtaken: nothing queued starts on its repo meanwhile, then the queued one starts once it is Done', async () => {
    writeProject(body());
    const { add, calls, release } = fakeAdd({ hold: true });
    const p = projects(add);
    const h = holder('job-holder');
    await p.start('Test', 'A', false);
    close(h);
    // Nick starts M by hand on the freed repo: its add is slow.
    const slow = p.start('Test', 'M', false);
    await flush();
    expect(started(calls)).toEqual(['M']);
    void p.tick();
    await flush();
    void p.tick();
    await flush();
    expect(started(calls)).toEqual(['M']);
    expect(queued()).toEqual(['A']);
    release();
    await slow;
    // M's job now exists and isn't Done: A still waits. Once it is Done, A goes.
    await p.tick();
    expect(started(calls)).toEqual(['M']);
    finish(jobOf('M'));
    const next = p.tick();
    await flush();
    expect(started(calls)).toEqual(['M', 'A']);
    release();
    await next;
    expect(queued()).toEqual([]);
  });

  it("keep going's own pick on the same pass takes the repo first, and the queued start waits", async () => {
    writeProject(body());
    const { add, calls } = fakeAdd();
    const p = projects(add);
    store.setKeepGoing('Test', true, 'now');
    const h = holder('job-holder');
    await p.start('Test', 'W', false); // a Won't: keep going never picks it
    expect(queued()).toEqual(['W']);
    close(h);
    await p.tick();
    // Keep going started M (a Must) first; W waits behind it.
    expect(started(calls)).toEqual(['M', 'X']);
    expect(queued()).toEqual(['W']);
    finish(jobOf('M'));
    store.setKeepGoing('Test', false, 'now');
    await p.tick();
    expect(started(calls)).toEqual(['M', 'X', 'W']);
  });

  it('an entry keep going starts itself leaves the queue quietly, with no note', async () => {
    writeProject(body());
    const { add, calls } = fakeAdd();
    const logged: string[] = [];
    const p = projects(add, { log: (l) => logged.push(l) });
    store.setKeepGoing('Test', true, 'now');
    const h = holder('job-holder');
    await p.start('Test', 'M', false);
    close(h);
    await p.tick();
    expect(started(calls)).toEqual(['M', 'X']);
    await p.tick();
    expect(queued()).toEqual([]);
    expect(row(p, 'M').queueNote).toBeUndefined();
    expect(logged).toEqual([]);
  });

  it('waits while the runner\'s restart hold is on, keeps the entry, and starts once the hold ends', async () => {
    writeProject(body());
    const { add, calls } = fakeAdd();
    let held = true;
    const p = projects(add, { held: () => held });
    const h = holder('job-holder');
    await p.start('Test', 'A', false);
    close(h);
    await p.tick();
    expect(calls).toEqual([]);
    expect(queued()).toEqual(['A']);
    held = false;
    await p.tick();
    expect(started(calls)).toEqual(['A']);
    expect(queued()).toEqual([]);
  });
});

describe('dependencies', () => {
  it('a job queued with Start anyway starts when the repo frees even though its dependency is not merged', async () => {
    writeProject(body());
    const { add, calls } = fakeAdd();
    const p = projects(add);
    const h = holder('job-holder');
    expect(await p.start('Test', 'B', true)).toBeNull();
    expect(store.queuedStarts()[0]).toMatchObject({ plannedId: 'B', anyway: true });
    expect(row(p, 'B').queued?.line).toBe('Waiting for r1 (behind job-holder) · Start anyway');
    close(h);
    await p.tick();
    expect(started(calls)).toEqual(['B']);
  });

  it('a job queued without it stays queued, names what it waits on, does not hold the repo for the next entry, and starts once the dependency merges', async () => {
    writeProject(body());
    const { add, calls } = fakeAdd();
    const p = projects(add);
    const h = holder('job-holder');
    await p.start('Test', 'B', false);
    await p.start('Test', 'W', false);
    // Working order puts phase One's W before phase Two's B: Nick moves B to the front.
    expect(queued()).toEqual(['W', 'B']);
    expect(p.moveQueued('Test', 'B', 'up')).toBeNull();
    expect(queued()).toEqual(['B', 'W']);
    close(h);
    await p.tick();
    expect(started(calls)).toEqual(['W']);
    expect(queued()).toEqual(['B']);
    expect(row(p, 'B').queued?.line).toMatch(/^Waiting for r1 \(behind job-/); // W holds r1 now
    finish(jobOf('W'));
    await p.tick();
    expect(started(calls)).toEqual(['W']);
    expect(row(p, 'B').queued?.line).toBe('Queued: starts once A merges (or choose Start anyway)');
    // A merges: B is no longer waiting on anything.
    store.saveJob({ ...createJob({ id: 'job-a', request: 'Do A', kind: 'build', repoPath: R1, baseBranch: 'main', project: { project: 'Test', plannedId: 'A' } }, '2026-12-21T09:00:00.000Z'), stage: 'done', closed: null, prUrl: 'https://x/pr/9' });
    await p.tick();
    expect(started(calls)).toEqual(['W', 'B']);
  });

  it('Start anyway on one queued without it raises anyway, and a plain Start after never lowers it or moves it', async () => {
    writeProject(body());
    const { add } = fakeAdd();
    const p = projects(add);
    holder('job-holder');
    await p.start('Test', 'A', false);
    await p.start('Test', 'B', false);
    await p.start('Test', 'B', true);
    await p.start('Test', 'B', false);
    // A (phase One) is placed before B (phase Two), by working order; B keeps its place and its raised anyway.
    expect(store.queuedStarts().map((e) => [e.plannedId, e.anyway])).toEqual([['A', false], ['B', true]]);
  });
});

describe('a queued start that changed', () => {
  async function queuedA(rig: Rig = {}) {
    writeProject(body());
    const fake = fakeAdd();
    const p = projects(fake.add, rig);
    const h = holder('job-holder');
    await p.start('Test', 'A', false);
    await p.start('Test', 'X', false); // r2 is free: starts at once, never queued
    return { p, h, calls: fake.calls };
  }

  const cases: { name: string; change: (h: Job) => void; note: RegExp; rig?: Rig }[] = [
    { name: 'was removed from the project file', change: () => writeProject(body({ jobs: (j) => j.filter((x) => (x as { id: string }).id !== 'A') })), note: /A was removed from Test/ },
    {
      name: "was made a Won't",
      change: () => writeProject(body({ jobs: (j) => j.map((x) => ((x as { id: string }).id === 'A' ? { ...x, moscow: 'wont' } : x)) })),
      note: /A was made Won't/,
    },
    {
      name: 'was done elsewhere',
      change: () => writeProject(body({ jobs: (j) => j.map((x) => ((x as { id: string }).id === 'A' ? { ...x, done: 'merged by hand' } : x)) })),
      note: /A was done outside the project: merged by hand/,
    },
    {
      name: 'was given a problem (an unknown dependency)',
      change: () => writeProject(body({ jobs: (j) => j.map((x) => ((x as { id: string }).id === 'A' ? { ...x, dependsOn: ['Q'] } : x)) })),
      note: /A has a problem: .*Q/,
    },
  ];
  for (const c of cases) {
    it(`drops with a note, a log line and no start when its planned job ${c.name}`, async () => {
      const logged: string[] = [];
      const { p, h, calls } = await queuedA({ log: (l) => logged.push(l) });
      expect(queued()).toEqual(['A']);
      c.change(h);
      close(h);
      await p.tick();
      expect(started(calls).filter((id) => id === 'A')).toEqual([]);
      expect(queued()).toEqual([]);
      expect(store.allJobs().some((j) => j.project?.plannedId === 'A')).toBe(false);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatch(c.note);
      expect(logged[0]).toContain('taken off the queue');
      const note = p.views().projects[0]!.phases.flatMap((ph) => ph.jobs).find((j) => j.id === 'A')?.queueNote;
      if (note !== undefined) expect(note).toMatch(c.note);
      else expect(c.name).toBe('was removed from the project file'); // a removed job has no row to show it
      // Another tick doesn't log it again.
      await p.tick();
      expect(logged).toHaveLength(1);
    });
  }

  it("drops with a note when its repo is no longer added, and starts nothing", async () => {
    writeProject(body());
    const { add, calls } = fakeAdd();
    let repos: KnownRepoName[] = REPOS;
    const logged: string[] = [];
    const p = projects(add, { repos: () => repos, log: (l) => logged.push(l) });
    const h = holder('job-holder');
    await p.start('Test', 'A', false);
    repos = [{ name: 'r2', path: R2 }];
    close(h);
    await p.tick();
    expect(calls).toEqual([]);
    expect(queued()).toEqual([]);
    expect(row(p, 'A').queueNote).toMatch(/Taken off the queue: A has a problem: no repo called r1/);
    expect(logged).toHaveLength(1);
    // The note stays until Nick starts that job again.
    repos = REPOS;
    expect(row(p, 'A').queueNote).toMatch(/Taken off the queue/);
    expect(await p.start('Test', 'A', false)).toBeNull();
    expect(started(calls)).toEqual(['A']);
    expect(row(p, 'A').queueNote).toBeUndefined();
  });

  it("a repos.json or a project file that doesn't read leaves the queue alone: nothing dropped, nothing started", async () => {
    writeProject(body());
    const { add, calls } = fakeAdd();
    let broken = false;
    const p = projects(add, {
      repos: () => {
        if (broken) throw new Error('repos.json does not parse');
        return REPOS;
      },
    });
    const h = holder('job-holder');
    await p.start('Test', 'A', false);
    close(h);
    broken = true;
    await p.tick();
    expect(calls).toEqual([]);
    expect(queued()).toEqual(['A']);
    broken = false;
    writeProject('{ "name": "Test", ');
    await p.tick();
    expect(calls).toEqual([]);
    expect(queued()).toEqual(['A']);
    writeProject(body());
    await p.tick();
    expect(started(calls)).toEqual(['A']);
  });

  it('a job started some other way (running) leaves the queue with a note, never started twice', async () => {
    writeProject(body());
    const { add, calls } = fakeAdd();
    const p = projects(add);
    const h = holder('job-holder');
    await p.start('Test', 'A', false);
    store.saveJob({ ...createJob({ id: 'job-other', request: 'Do A', kind: 'build', repoPath: R2, baseBranch: 'main', project: { project: 'Test', plannedId: 'A' } }, '2026-12-21T09:30:00.000Z'), stage: 'building' });
    close(h);
    await p.tick();
    expect(calls).toEqual([]);
    expect(row(p, 'A').queueNote).toMatch(/A is already running as job-other/);
  });
});

describe('the queue survives a restart', () => {
  it('a new Store and Projects on the same file read it in the same order, and run it when the repo frees', async () => {
    writeProject(body());
    const first = fakeAdd();
    const p1 = projects(first.add);
    const h = holder('job-holder');
    await p1.start('Test', 'A', false);
    await p1.start('Test', 'M', false);
    await p1.start('Test', 'W', true);
    expect(p1.moveQueued('Test', 'W', 'up')).toBeNull();
    const before = queued();
    store.close();
    store = new Store(join(dir, 'jobs.sqlite'));
    const second = fakeAdd();
    const p2 = projects(second.add);
    expect(queued()).toEqual(before);
    expect(p2.queueView().map((q) => q.plannedId)).toEqual(before);
    await p2.tick();
    expect(second.calls).toEqual([]);
    close(store.getJob(h.id)!);
    await p2.tick();
    expect(started(second.calls)).toEqual([before[0]]);
  });
});

describe('taking one off, and reordering', () => {
  async function three() {
    writeProject(body());
    const fake = fakeAdd();
    const p = projects(fake.add);
    const h = holder('job-holder');
    for (const id of ['M', 'A', 'W']) await p.start('Test', id, false);
    return { p, h, calls: fake.calls };
  }

  it('Take it off the queue removes it, starts nothing, and the row goes back to offered; one not queued gets a reason', async () => {
    const { p, h, calls } = await three();
    expect(p.unqueue('Test', 'A')).toBeNull();
    expect(queued()).toEqual(['M', 'W']);
    expect(row(p, 'A').queued).toBeUndefined();
    expect(row(p, 'A').state).toBe('offered');
    expect(p.unqueue('Test', 'A')).toBe('A is not queued');
    expect(p.unqueue('Nope', 'A')).toBe('no project called Nope');
    expect(calls).toEqual([]);
    close(h);
    await p.tick();
    expect(started(calls)).toEqual(['M']);
    expect(queued()).toEqual(['W']);
  });

  it('Up, Down and a drop before another change the order they run in, and queueView and the pass use the new one', async () => {
    const { p, h, calls } = await three();
    expect(queued()).toEqual(['M', 'A', 'W']);
    expect(p.moveQueued('Test', 'W', 'up')).toBeNull();
    expect(queued()).toEqual(['M', 'W', 'A']);
    expect(p.moveQueued('Test', 'M', 'down')).toBeNull();
    expect(queued()).toEqual(['W', 'M', 'A']);
    expect(p.moveQueued('Test', 'A', { before: { project: 'Test', plannedId: 'W' } })).toBeNull();
    expect(queued()).toEqual(['A', 'W', 'M']);
    expect(p.moveQueued('Test', 'M', { index: 0 })).toBeNull();
    expect(p.queueView().map((q) => [q.plannedId, q.place])).toEqual([['M', 1], ['A', 2], ['W', 3]]);
    // Past the ends is a no-op; the first of the whole queue runs first.
    expect(p.moveQueued('Test', 'M', 'up')).toBeNull();
    expect(p.moveQueued('Test', 'W', 'down')).toBeNull();
    expect(queued()).toEqual(['M', 'A', 'W']);
    expect(p.moveQueued('Test', 'W', { before: { project: 'Test', plannedId: 'A' } })).toBeNull();
    close(h);
    await p.tick();
    expect(started(calls)).toEqual(['M']);
  });

  it("Up moves past the nearest queued start on the same repo, not just the neighbour, and refuses one not queued", async () => {
    writeProject(body());
    const { add } = fakeAdd();
    const p = projects(add);
    holder('job-holder');
    holder('job-h2', R2);
    await p.start('Test', 'A', false);
    await p.start('Test', 'X', false); // r2
    await p.start('Test', 'W', false);
    expect(queued()).toEqual(['A', 'X', 'W']);
    p.moveQueued('Test', 'W', 'up');
    expect(queued()).toEqual(['W', 'A', 'X']);
    expect(p.moveQueued('Test', 'B', 'up')).toBe('B is not queued');
    expect(p.moveQueued('Test', 'A', { before: { project: 'Test', plannedId: 'Z' } })).toBe('Z is not queued');
  });
});

describe('while a start waits', () => {
  it('nothing runs or costs: no job, no run, no approval, nothing waiting on Nick, no board card', async () => {
    writeProject(body());
    const { add, calls } = fakeAdd();
    const p = projects(add);
    const h = holder('job-holder');
    const jobsBefore = JSON.stringify(store.allJobs());
    const boardBefore = JSON.stringify(boardOf(store.allJobs(), Date.parse('2026-12-21T10:00:00Z'), new Set(), [], undefined).columns);
    for (const id of ['A', 'M', 'W']) await p.start('Test', id, false);
    await p.tick();
    expect(calls).toEqual([]);
    expect(JSON.stringify(store.allJobs())).toBe(jobsBefore);
    expect(store.runsFor('job-holder')).toEqual([]);
    expect(store.allRuns()).toEqual([]);
    expect(store.allApprovals()).toEqual([]);
    expect(store.allJobs().some(waitsOnYou)).toBe(false);
    expect(JSON.stringify(boardOf(store.allJobs(), Date.parse('2026-12-21T10:00:00Z'), new Set(), [], undefined).columns)).toBe(boardBefore);
    void h;
  });
});
