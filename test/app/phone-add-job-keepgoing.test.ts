// The phone's add-job must start nothing (request item 2, N2's rule: never start a job from the phone), even where
// keep going is on for the project. The phone may switch keep going on itself (its keep-going verb), so add-job plus
// keep-going must not add up to a start from the phone.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { windowActions } from '../../src/app/actions.js';
import { type PhoneAction, type PhoneDeps, applyAction } from '../../src/app/phone.js';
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
let projects: Projects;
let deps: PhoneDeps;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-phone-keep-'));
  store = new Store(join(dir, 'jobs.sqlite'));
  add = vi.fn<AddJob>(async () => undefined as never);
  projects = new Projects({ dataDir: dir, store, add, repos: () => REPOS, now: () => new Date(AT), newId: () => 'job-1' });
  const runner = { dispatch: vi.fn(), answerApproval: vi.fn(), markMerged: vi.fn(), mergeNow: vi.fn(), mergeWhenReady: vi.fn() };
  deps = { waits: () => [], jobs: () => store.allJobs(), actions: windowActions({ runner: runner as never, projects }), note: () => {} };
});

afterEach(() => {
  projects.stop?.();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

let n = 1;
const act = (over: Partial<PhoneAction>): Promise<{ result: string; reason: string | null }> =>
  applyAction({ id: n++, target: 'project', ref: 'Test', verb: 'add-job', answerId: null, note: null, on: null, ...over }, deps);

it('a job planned from NEURO is not started by keep going: Nick starts it on the laptop', async () => {
  mkdirSync(join(dir, 'projects'), { recursive: true });
  // Open, with a current phase, and nothing keep going would start: its one job is a Won't.
  writeFileSync(
    join(dir, 'projects', 'test.json'),
    JSON.stringify({ name: 'Test', goal: 'g', phases: [{ name: 'Now', jobs: [{ id: 'D1', request: 'Do D1', repo: 'r1', dependsOn: [], doneWhen: 'x', moscow: 'wont' }] }] }),
  );
  // Both from the phone: keep going on (allowed), then add a job.
  expect(await act({ verb: 'keep-going', on: true })).toEqual({ result: 'done', reason: null });
  await projects.tick();
  expect(add).not.toHaveBeenCalled();
  expect(await act({ job: { repo: 'r2', request: 'Fix the export', neuroTask: { id: 'task-41', title: 'Fix the export' } } })).toEqual({ result: 'done', reason: null });

  // The projects folder watch ticks keep going after the file is written (main.ts watchProjects).
  await projects.tick();
  expect(add).not.toHaveBeenCalled();
});
