import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { control } from '../../src/control.js';
import type { Exec } from '../../src/runner/exec.js';
import type { Runner } from '../../src/runner/runner.js';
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
    u.allowOthers();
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
    u.allowOthers();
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
    u.allowOthers();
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
    u.allowOthers();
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

describe('Up next only BAU / Chapter C, Nick\'s own first', () => {
  it('filters every tier on Squad BAU and Chapter C (DevOps)', () => {
    for (const jql of Object.values(DEFAULT_QUEUES)) {
      expect(jql).toContain('"Squad" = "BAU"');
      expect(jql).toContain('cf[15392] = "Chapter C (DevOps)"');
    }
    expect(Object.keys(DEFAULT_QUEUES).sort()).toEqual(['chapter', 'mine', 'unassigned']);
  });

  it('with none of his own, asks instead of suggesting, without reading Jira again', async () => {
    const { exec, calls } = fakeTwg([
      { when: DEFAULT_QUEUES.unassigned, issues: [issue('ND-1')] },
      { when: DEFAULT_QUEUES.chapter, issues: [issue('ND-2')] },
    ]);
    const u = upNext(exec);
    await u.refresh();
    const reads = calls.length;
    expect(u.view()).toMatchObject({ suggestion: null, askOthers: 2 });
    expect(await control(null as unknown as Runner, store, () => {}, u)('upnext')).toContain('none of yours left: 2 others waiting (upnext others to see them)');
    expect(calls).toHaveLength(reads);
  });

  it('asks too when his own are all skipped, and a skip that leaves only others doesn\'t read Jira', async () => {
    const { exec, calls } = fakeTwg([
      { when: DEFAULT_QUEUES.mine, issues: [issue('ND-9')] },
      { when: DEFAULT_QUEUES.unassigned, issues: [issue('ND-1')] },
      { when: DEFAULT_QUEUES.chapter, issues: [issue('ND-2')] },
    ]);
    const u = upNext(exec);
    await u.refresh();
    expect(u.view()).toMatchObject({ suggestion: { candidate: { key: 'ND-9' } }, askOthers: 0 });
    const reads = calls.length;
    u.skip('ND-9');
    expect(u.view()).toMatchObject({ suggestion: null, askOthers: 2 });
    expect(calls).toHaveLength(reads);
  });

  it('after the yes, suggests the best other (unassigned before chapter) from what it holds', async () => {
    const { exec, calls } = fakeTwg([
      { when: DEFAULT_QUEUES.unassigned, issues: [issue('ND-1', { priority: { name: 'Minor' } })] },
      { when: DEFAULT_QUEUES.chapter, issues: [issue('ND-2', { priority: { name: 'Blocker' } })] },
    ]);
    const u = upNext(exec);
    await u.refresh();
    const reads = calls.length;
    const out = await control(null as unknown as Runner, store, () => {}, u)('upnext others');
    expect(out).toContain('ND-1 Summary of ND-1');
    expect(u.view()).toMatchObject({ suggestion: { candidate: { key: 'ND-1' } }, askOthers: 0 });
    expect(calls).toHaveLength(reads);
  });

  it('forgets the yes once one of his own is open again, and asks again when those run out', async () => {
    const mine: object[] = [];
    const { exec, calls } = fakeTwg([
      { when: DEFAULT_QUEUES.mine, issues: mine },
      { when: DEFAULT_QUEUES.unassigned, issues: [issue('ND-1')] },
    ]);
    const u = upNext(exec);
    await u.refresh();
    u.allowOthers();
    expect(u.view().suggestion?.candidate.key).toBe('ND-1');
    mine.push(issue('ND-5'));
    await u.refresh();
    expect(u.view()).toMatchObject({ suggestion: { candidate: { key: 'ND-5' } }, askOthers: 0 });
    const reads = calls.length;
    u.notMine('ND-5');
    expect(u.view()).toMatchObject({ suggestion: null, askOthers: 1 });
    expect(calls).toHaveLength(reads);
  });

  it('forgets the yes when a read finds one of his, even if the window never showed it', async () => {
    const mine: object[] = [];
    const { exec } = fakeTwg([
      { when: DEFAULT_QUEUES.mine, issues: mine },
      { when: DEFAULT_QUEUES.unassigned, issues: [issue('ND-1')] },
    ]);
    const u = upNext(exec);
    await u.refresh();
    u.allowOthers();
    mine.push(issue('ND-5'));
    await u.refresh();
    u.skip('ND-5');
    expect(u.view()).toMatchObject({ suggestion: null, askOthers: 1 });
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
    u.allowOthers();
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
    u.allowOthers();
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

describe('Up next with twg signed out', () => {
  it('shows the sign-in card when a read fails and twg says it is signed out, and clears it once a read works', async () => {
    let signedIn = false;
    const exec: Exec = async () =>
      signedIn ? { code: 0, stdout: JSON.stringify({ data: { issues: [] } }), stderr: '' } : { code: 1, stdout: '', stderr: 'not signed in' };
    const u = new UpNext({
      exec,
      store,
      dataDir: dir,
      busyKeys: () => new Set(),
      onChange: () => {},
      now: () => new Date('2026-12-12T10:00:00Z'),
      signInProbe: async () => (signedIn ? 'ok' : 'signed-out'),
    });
    await u.refresh();
    expect(u.view().signIn).toEqual({ tool: 'twg', missing: false });
    expect(u.heldOnSignIn()).toBe(true);
    signedIn = true;
    await u.refresh();
    expect(u.view().signIn).toBeNull();
    expect(u.heldOnSignIn()).toBe(false);
  });

  it('a failed read while twg says signed in is only an error, and with no probe there is no card', async () => {
    const { exec } = fakeTwg([{ when: DEFAULT_QUEUES.mine, issues: 'fail' }]);
    const probed = new UpNext({ exec, store, dataDir: dir, busyKeys: () => new Set(), onChange: () => {}, signInProbe: async () => 'ok' });
    await probed.refresh();
    expect(probed.view().signIn).toBeNull();
    expect(probed.view().error).not.toBeNull();
    const bare = upNext(exec);
    await bare.refresh();
    expect(bare.view().signIn).toBeNull();
  });
});

describe("Up next waits on twg's account (done-when 10)", () => {
  it('reads nothing and says why while the hold is on, then reads once it lifts', async () => {
    const { exec, calls } = fakeTwg([{ when: DEFAULT_QUEUES.mine, issues: [issue('ND-1')] }]);
    let hold: string | null = "Waiting for you to confirm twg's account on Setup";
    const u = new UpNext({
      exec,
      store,
      dataDir: dir,
      busyKeys: () => new Set(),
      onChange: () => {},
      now: () => new Date('2026-12-12T10:00:00Z'),
      productOf: async () => 'Product',
      accountHold: () => hold,
    });
    await u.refresh();
    expect(calls).toEqual([]);
    expect(u.view()).toMatchObject({ accountHold: "Waiting for you to confirm twg's account on Setup", readAt: null, suggestion: null });
    expect(u.heldOnAccount()).toBe(true);

    hold = null;
    expect(u.view().accountHold).toBeNull();
    await u.refresh();
    expect(calls.length).toBeGreaterThan(0);
    expect(u.view().suggestion?.candidate.key).toBe('ND-1');
    expect(u.heldOnAccount()).toBe(false);
  });

  it('with no hold given, reads as before', async () => {
    const { exec, calls } = fakeTwg([]);
    const u = upNext(exec);
    await u.refresh();
    expect(calls.length).toBeGreaterThan(0);
    expect(u.view().accountHold).toBeNull();
  });
});

describe('ctl setup', () => {
  it('prints one line per row', async () => {
    const at = '2026-12-13T09:00:00.000Z';
    const setup = {
      check: async () => [
        { tool: 'claude' as const, check: { tool: 'claude' as const, state: 'ok' as const, detail: null, account: null, at }, checking: false, watch: null, confirmed: null },
        { tool: 'git' as const, check: { tool: 'git' as const, state: 'ok' as const, detail: '2.47.0', account: null, at }, checking: false, watch: null, confirmed: null },
        { tool: 'gh' as const, check: { tool: 'gh' as const, state: 'missing' as const, detail: null, account: null, at }, checking: false, watch: null, confirmed: null },
        { tool: 'twg' as const, check: { tool: 'twg' as const, state: 'cant-read' as const, detail: 'ND', account: null, at }, checking: false, watch: null, confirmed: null },
      ],
    };
    const out = await control(null as unknown as Runner, store, () => {}, undefined, undefined, undefined, setup)('setup');
    expect(out.split('\n')).toEqual([
      'claude ok     signed in',
      'git    ok     git 2.47.0 installed',
      'gh     needs  not installed',
      "twg    needs  signed in, can't read ND",
    ]);
    expect(await control(null as unknown as Runner, store, () => {})('setup')).toBe('setup is not set up here');
  });
});

describe('Up next once the app is quitting (stop)', () => {
  /** A store that fails the test on any call. */
  const noStore = new Proxy({} as Store, {
    get: (_t, prop) => {
      throw new Error(`the store was called (${String(prop)}) after stop`);
    },
  });

  it('refresh after stop reads nothing: no store call, no Jira read, no change', async () => {
    const { exec, calls } = fakeTwg([{ when: DEFAULT_QUEUES.unassigned, issues: [issue('ND-1')] }]);
    let changes = 0;
    let holds = 0;
    const u = new UpNext({
      exec,
      store: noStore,
      dataDir: dir,
      busyKeys: () => {
        throw new Error('busyKeys read after stop');
      },
      onChange: () => (changes += 1),
      accountHold: () => {
        holds += 1;
        return null;
      },
    });
    u.stop();
    await expect(u.refresh()).resolves.toBeUndefined();
    expect(() => u.view()).not.toThrow();
    expect(() => u.skip('ND-1')).not.toThrow();
    expect(calls).toEqual([]);
    expect(changes).toBe(0);
    expect(holds).toBe(0);
  });

  it('a read in flight when it stops ends without touching the store or telling anyone', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const exec: Exec = async () => {
      await gate;
      return { code: 0, stdout: JSON.stringify({ data: { issues: [issue('ND-1')] } }), stderr: '' };
    };
    let storeCalls = 0;
    let changes = 0;
    const counting = new Proxy(store, {
      get: (t, prop) => {
        storeCalls += 1;
        return Reflect.get(t, prop, t) as unknown;
      },
    });
    const u = new UpNext({ exec, store: counting, dataDir: dir, busyKeys: () => new Set(), onChange: () => (changes += 1) });
    const reading = u.refresh();
    const before = { storeCalls, changes };
    u.stop();
    release();
    await reading;
    expect(storeCalls).toBe(before.storeCalls);
    expect(changes).toBe(before.changes);
  });
});
