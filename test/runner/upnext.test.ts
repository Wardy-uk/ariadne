import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Exec } from '../../src/runner/exec.js';
import { DEFAULT_QUEUES, UpNext } from '../../src/runner/upnext.js';
import { Store } from '../../src/store/store.js';

let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-upnext-'));
  store = new Store(join(dir, 'jobs.sqlite'));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const issue = (key: string, over: object = {}) => ({
  key,
  summary: `Summary of ${key}`,
  status: { name: 'To Do' },
  priority: { name: 'Normal' },
  assignee: null,
  created: '2026-12-02T10:00:00.000+0000',
  issuelinks: [],
  ...over,
});

/** A fake twg: answers each JQL query from the table, by the start of its JQL, and records every call. */
function fakeTwg(answers: { when: string; issues: object[] | 'fail' }[]) {
  const calls: string[][] = [];
  const exec: Exec = async (file, args) => {
    calls.push([file, ...args]);
    const jql = args[args.indexOf('--jql') + 1] ?? '';
    const a = answers.find((x) => jql.startsWith(x.when) || jql.includes(x.when));
    if (a?.issues === 'fail') return { code: 1, stdout: '', stderr: 'not signed in' };
    return { code: 0, stdout: JSON.stringify({ data: { issues: a?.issues ?? [] } }), stderr: '' };
  };
  return { exec, calls };
}

function upNext(exec: Exec, busy: string[] = []) {
  return new UpNext({ exec, store, dataDir: dir, busyKeys: () => new Set(busy), onChange: () => {}, now: () => new Date('2026-12-12T10:00:00Z') });
}

describe('Up next reading Jira', () => {
  it('reads each tier by named fields and JQL, as plain JSON, and suggests the best', async () => {
    const { exec, calls } = fakeTwg([
      { when: DEFAULT_QUEUES.mine, issues: [] },
      { when: DEFAULT_QUEUES.unassigned, issues: [issue('ND-2', { issuelinks: [{ inwardIssue: { key: 'NT-9' } }] }), issue('ND-1')] },
      { when: DEFAULT_QUEUES.chapter, issues: [issue('ND-3', { priority: { name: 'Blocker' } })] },
      { when: 'key in (NT-9)', issues: [{ key: 'NT-9' }] },
    ]);
    const u = upNext(exec);
    await u.refresh();
    const view = u.view();
    expect(view.suggestion?.candidate.key).toBe('ND-2');
    expect(view.suggestion?.reason).toContain('NT-9 is overdue an update');
    expect(view.error).toBeNull();
    expect(calls).toHaveLength(4);
    for (const call of calls) {
      expect(call[0]).toBe('twg');
      expect(call.slice(-4)).toEqual(['-o', 'json', '--output-summary', 'none']);
      expect(call.join(' ')).not.toMatch(/description|--full|evidence/);
    }
  });

  it('re-ranks from what it holds after a skip, and reads Jira again only once nothing is left', async () => {
    const { exec, calls } = fakeTwg([{ when: DEFAULT_QUEUES.unassigned, issues: [issue('ND-1'), issue('ND-2')] }]);
    const u = upNext(exec);
    await u.refresh();
    const reads = calls.length;
    u.skip('ND-1');
    expect(u.view().suggestion?.candidate.key).toBe('ND-2');
    expect(calls).toHaveLength(reads);
    u.notMine('ND-2');
    await u.refresh();
    expect(calls.length).toBeGreaterThan(reads);
    expect(u.view().suggestion).toBeNull();
    expect(store.dismissals().map((d) => [d.key, d.kind])).toEqual([
      ['ND-1', 'skip'],
      ['ND-2', 'not-mine'],
    ]);
  });

  it('reads the priority named Unset as none', async () => {
    const { exec } = fakeTwg([{ when: DEFAULT_QUEUES.mine, issues: [issue('ND-1', { priority: { name: 'Unset' } })] }]);
    const u = upNext(exec);
    await u.refresh();
    expect(u.view().suggestion?.candidate.priority).toBeNull();
    expect(u.view().suggestion?.reason).toContain('no priority set');
  });

  it('never suggests a ticket a job is already on', async () => {
    const { exec } = fakeTwg([{ when: DEFAULT_QUEUES.unassigned, issues: [issue('ND-1'), issue('ND-2')] }]);
    const u = upNext(exec, ['ND-1']);
    await u.refresh();
    expect(u.view().suggestion?.candidate.key).toBe('ND-2');
  });

  it('says why when Jira cannot be read', async () => {
    const { exec } = fakeTwg([{ when: DEFAULT_QUEUES.mine, issues: 'fail' }]);
    const u = upNext(exec);
    await u.refresh();
    expect(u.view().error).toContain('not signed in');
    expect(u.view().suggestion).toBeNull();
  });

  it('still suggests when the linked NT check fails, and says so', async () => {
    const { exec } = fakeTwg([
      { when: DEFAULT_QUEUES.unassigned, issues: [issue('ND-1', { issuelinks: [{ outwardIssue: { key: 'NT-9' } }] })] },
      { when: 'key in (NT-9)', issues: 'fail' },
    ]);
    const u = upNext(exec);
    await u.refresh();
    expect(u.view().suggestion?.candidate.key).toBe('ND-1');
    expect(u.view().error).toContain('Ranked without the linked NT check');
  });

  it('takes a tier\'s JQL from upnext.json', async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'upnext.json'), JSON.stringify({ queues: { chapter: 'project = ND AND cf[15391] = "BAU"' } }));
    const { exec, calls } = fakeTwg([]);
    await upNext(exec).refresh();
    expect(calls.map((c) => c[c.indexOf('--jql') + 1])).toContain('project = ND AND cf[15391] = "BAU"');
  });
});

describe('Up next and the repo', () => {
  it('reads the product of the ticket shown once, then offers the one repo that serves it', async () => {
    const { exec } = fakeTwg([{ when: DEFAULT_QUEUES.unassigned, issues: [issue('ND-1')] }]);
    const asked: string[] = [];
    let changed = 0;
    const u = new UpNext({
      exec,
      store,
      dataDir: dir,
      busyKeys: () => new Set(),
      onChange: () => (changed += 1),
      now: () => new Date('2026-12-12T10:00:00Z'),
      productOf: async (key) => {
        asked.push(key);
        return 'Members Hub';
      },
      reposFor: (product) => (product === 'Members Hub' ? [{ path: 'C:/r/hub' }] : []),
    });
    await u.refresh();
    expect(u.view().product).toBeNull();
    await new Promise((r) => setTimeout(r, 0));
    expect(changed).toBeGreaterThan(1);
    expect(u.view()).toMatchObject({ product: 'Members Hub', repoPath: 'C:/r/hub' });
    expect(u.productOf('ND-1')).toBe('Members Hub');
    expect(asked).toEqual(['ND-1']);
  });

  it('offers no repo when more than one serves the product, or the product cannot be read', async () => {
    const { exec } = fakeTwg([{ when: DEFAULT_QUEUES.unassigned, issues: [issue('ND-1'), issue('ND-2')] }]);
    const u = new UpNext({
      exec,
      store,
      dataDir: dir,
      busyKeys: () => new Set(),
      onChange: () => {},
      now: () => new Date('2026-12-12T10:00:00Z'),
      productOf: async (key) => {
        if (key === 'ND-2') throw new Error('not signed in');
        return 'Yomdel';
      },
      reposFor: () => [{ path: 'C:/r/a' }, { path: 'C:/r/b' }],
    });
    await u.refresh();
    const first = u.view().suggestion?.candidate.key ?? '';
    await new Promise((r) => setTimeout(r, 0));
    expect(u.view().repoPath).toBeNull();
    u.skip(first);
    u.view();
    await new Promise((r) => setTimeout(r, 0));
    expect(u.view().product).toBe(first === 'ND-1' ? null : 'Yomdel');
    expect(u.view().repoPath).toBeNull();
  });
});
