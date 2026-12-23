import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createJob } from '../../src/core/job.js';
import { type ExtraRepo, extrasOf } from '../../src/core/multirepo.js';
import { Store, type Workspace, workspaceReady } from '../../src/store/store.js';

const dirs: string[] = [];
const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'ws-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const primary: Workspace = { jobId: 'j', worktree: 'W/j', branch: 'work-loop/j', baseBranch: 'main', baseCommit: 'c0' };
const extraWs = (repo: string, position?: number): Workspace => ({
  jobId: 'j',
  repo,
  repoPath: `R/${repo}`,
  worktree: `W/j/${repo}`,
  branch: 'work-loop/j',
  baseBranch: 'trunk',
  baseCommit: `c-${repo}`,
  state: 'ready',
  ...(position === undefined ? {} : { position }),
});
const extraRepo = (name: string, after: string | null): ExtraRepo => ({ name, repoPath: `R/${name}`, baseBranch: 'trunk', prRemote: 'origin', after });
const columnsOf = (store: Store, table: string): string[] =>
  (store as unknown as { db: { prepare(sql: string): { all(): { name: string }[] } } }).db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);

describe('workspaces keyed by job and repo (MR1)', () => {
  it('keeps a single-repo job exactly as before: one row, the five fields it always had, replaced when saved again', () => {
    const store = new Store(':memory:');
    store.saveWorkspace(primary);
    expect(store.getWorkspace('j')).toStrictEqual(primary);
    expect(store.getWorkspaces('j')).toStrictEqual([primary]);
    store.saveWorkspace({ ...primary, baseCommit: 'c1' });
    expect(store.getWorkspace('j')?.baseCommit).toBe('c1');
    expect(store.getWorkspaces('j')).toHaveLength(1);
    expect(store.getWorkspace('nope')).toBeNull();
    expect(store.getWorkspaces('nope')).toEqual([]);
    // A row with no state is a ready one.
    expect(workspaceReady(primary)).toBe(true);
  });

  it('keeps one job’s rows apart from another’s', () => {
    const store = new Store(':memory:');
    store.saveWorkspace(primary);
    store.saveWorkspace({ ...primary, jobId: 'k', worktree: 'W/k' });
    store.saveWorkspace(extraWs('b'));
    expect(store.getWorkspace('k')?.worktree).toBe('W/k');
    expect(store.getWorkspaces('k')).toHaveLength(1);
    expect(store.getWorkspaces('j')).toHaveLength(2);
  });

  it('round-trips a job with two extras: getWorkspace is the primary, getWorkspaces all three in order', () => {
    const store = new Store(':memory:');
    const job = { ...createJob({ id: 'j', request: 'r', kind: 'build', repoPath: 'R/a', baseBranch: 'main' }, 'T0'), extras: [extraRepo('b', 'a'), extraRepo('c', 'b')] };
    store.saveJob(job);
    expect(store.getJob('j')).toEqual(job);
    expect(extrasOf(store.getJob('j') as never).map((e) => e.name)).toEqual(['b', 'c']);

    // Saved out of order, with their places: the order read back is the places, not the order saved.
    store.saveWorkspace(extraWs('c', 2));
    store.saveWorkspace(primary);
    store.saveWorkspace(extraWs('b', 1));

    expect(store.getWorkspace('j')).toStrictEqual(primary);
    const all = store.getWorkspaces('j');
    expect(all.map((w) => w.repo)).toEqual([undefined, 'b', 'c']);
    expect(all[0]).toStrictEqual(primary);
    expect(all[1]).toStrictEqual(extraWs('b', 1));
    expect(all[2]).toStrictEqual(extraWs('c', 2));
  });

  it('puts an extra saved with no place after the others, and keeps its place when saved again', () => {
    const store = new Store(':memory:');
    store.saveWorkspace(primary);
    store.saveWorkspace(extraWs('b'));
    store.saveWorkspace(extraWs('c'));
    expect(store.getWorkspaces('j').map((w) => [w.repo, w.position])).toEqual([[undefined, undefined], ['b', 1], ['c', 2]]);
    store.saveWorkspace({ ...extraWs('b'), baseCommit: 'new' });
    expect(store.getWorkspaces('j').map((w) => [w.repo, w.position, w.baseCommit])).toEqual([[undefined, undefined, 'c0'], ['b', 1, 'new'], ['c', 2, 'c-c']]);
  });

  it('records a workspace as creating before git makes it, and ready after: the same row, replaced', () => {
    const store = new Store(':memory:');
    store.saveWorkspace(primary);
    store.saveWorkspace({ ...extraWs('b', 1), state: 'creating' });
    expect(store.getWorkspaces('j')[1]?.state).toBe('creating');
    expect(workspaceReady(store.getWorkspaces('j')[1] as Workspace)).toBe(false);
    store.saveWorkspace(extraWs('b', 1));
    expect(store.getWorkspaces('j')).toHaveLength(2);
    expect(store.getWorkspaces('j')[1]?.state).toBe('ready');
    // The primary may be recorded as creating too: getWorkspace still returns it, with its state.
    store.saveWorkspace({ ...primary, state: 'creating' });
    expect(store.getWorkspace('j')).toStrictEqual({ ...primary, state: 'creating' });
  });

  it('loads workspaces saved before this part: the old table is rebuilt once, each row becomes its job’s primary, unchanged', () => {
    const file = join(scratch(), 'jobs.sqlite');
    const old = new DatabaseSync(file);
    old.exec(`
      CREATE TABLE jobs (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE workspaces (
        job_id TEXT PRIMARY KEY, worktree TEXT NOT NULL, branch TEXT NOT NULL,
        base_branch TEXT NOT NULL, base_commit TEXT NOT NULL);
      INSERT INTO workspaces VALUES ('j', 'W/j', 'work-loop/j', 'main', 'c0');
      INSERT INTO workspaces VALUES ('k', 'W/k', 'work-loop/k', 'dev', 'c9');
    `);
    // A job saved before extras: its JSON has no such field.
    const { extras: _x, ...saved } = { ...createJob({ id: 'j', request: 'r', kind: 'build', repoPath: 'R/a', baseBranch: 'main' }, 'T0'), extras: undefined };
    old.prepare('INSERT INTO jobs VALUES (?, ?)').run('j', JSON.stringify(saved));
    old.close();

    const store = new Store(file);
    expect(store.getWorkspace('j')).toStrictEqual(primary);
    expect(store.getWorkspace('k')).toStrictEqual({ jobId: 'k', worktree: 'W/k', branch: 'work-loop/k', baseBranch: 'dev', baseCommit: 'c9' });
    expect(store.getWorkspaces('j')).toStrictEqual([primary]);
    expect(extrasOf(store.getJob('j') as never)).toEqual([]);
    expect(store.getJob('j')).toEqual(saved);
    // An extra can now be added beside the old primary.
    store.saveWorkspace(extraWs('b'));
    expect(store.getWorkspaces('j').map((w) => w.repo)).toEqual([undefined, 'b']);
    expect(columnsOf(store, 'workspaces')).toEqual(['job_id', 'repo', 'position', 'repo_path', 'worktree', 'branch', 'base_branch', 'base_commit', 'state', 'branch_made', 'pushed']);
    const tables = ((store as unknown as { db: { prepare(sql: string): { all(): { name: string }[] } } }).db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).map((t) => t.name);
    expect(tables).not.toContain('workspaces_before_repo');
    store.close();

    // Opened again, nothing is rebuilt and nothing is lost.
    const again = new Store(file);
    expect(again.getWorkspaces('j').map((w) => w.repo)).toEqual([undefined, 'b']);
    expect(again.getWorkspace('k')?.baseBranch).toBe('dev');
    again.close();
  });

  it('answers quietly after close(), like every other call', () => {
    const store = new Store(':memory:');
    store.saveWorkspace(primary);
    store.saveWorkspace(extraWs('b', 1));
    store.close();
    expect(() => store.saveWorkspace(extraWs('c', 2))).not.toThrow();
    expect(store.getWorkspace('j')).toBeNull();
    expect(store.getWorkspaces('j')).toEqual([]);
    store.close();
  });
});
