// npm run update (scripts/update-lib.mjs) with fakes: its refusals, the order of quit, wait, pull, setup and start,
// and how it finds out whether ARIADNE is running. The real update isn't run here: it would quit the running app.

import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type GitResult, type Running, type UpdateTools, changedFiles, controlOf, runUpdate } from '../../scripts/update-lib.mjs';

interface Fake {
  status?: string;
  branch?: string;
  running?: Running;
  gone?: boolean;
  pull?: GitResult;
  setup?: number;
}

function fakeUpdate(f: Fake = {}) {
  const calls: string[] = [];
  const said: string[] = [];
  const ok = (stdout: string): GitResult => ({ code: 0, stdout, stderr: '' });
  const tools: UpdateTools = {
    say: (line) => said.push(line),
    git: async (args) => {
      calls.push(`git ${args.join(' ')}`);
      if (args[0] === 'status') return ok(f.status ?? '');
      if (args[0] === 'rev-parse') return ok(`${f.branch ?? 'main'}\n`);
      if (args[0] === 'pull') return f.pull ?? ok('Already up to date.\n');
      throw new Error(`unexpected git ${args.join(' ')}`);
    },
    control: async () => {
      calls.push('quit');
      return f.running ?? { state: 'not-running' };
    },
    waitGone: async () => {
      calls.push('wait');
      return f.gone ?? true;
    },
    setup: async () => {
      calls.push('setup');
      return f.setup ?? 0;
    },
    start: () => {
      calls.push('start');
    },
  };
  return { tools, calls, said };
}

const RUNNING: Running = { state: 'running', pid: 4242, port: 5000 };
const READS = ['git status --porcelain', 'git rev-parse --abbrev-ref HEAD'];

describe('npm run update refuses', () => {
  it('on local changes or untracked files, naming them, and touches nothing', async () => {
    const t = fakeUpdate({ status: ' M src/x.ts\n?? notes.txt\n', running: RUNNING });
    expect(await runUpdate(t.tools)).toBe(1);
    expect(t.said).toEqual(['Not updating: this checkout has local changes (src/x.ts, notes.txt). Commit or remove them first.']);
    expect(t.calls).toEqual(['git status --porcelain']);
  });

  it('on another branch, naming it, and touches nothing', async () => {
    const t = fakeUpdate({ branch: 'feature-x', running: RUNNING });
    expect(await runUpdate(t.tools)).toBe(1);
    expect(t.said).toEqual(['Not updating: this checkout is on feature-x, not main. Switch to main first (git switch main).']);
    expect(t.calls).toEqual(READS);
  });

  it('on a detached HEAD, saying so, and touches nothing', async () => {
    const t = fakeUpdate({ branch: 'HEAD', running: RUNNING });
    expect(await runUpdate(t.tools)).toBe(1);
    expect(t.said[0]).toMatch(/^Not updating: this checkout is on a detached HEAD, not main\./);
    expect(t.calls).toEqual(READS);
  });

  it("when ARIADNE answers but doesn't take quit, or doesn't go", async () => {
    const odd = fakeUpdate({ running: { state: 'error', why: 'its control port answered 403 to quit' } });
    expect(await runUpdate(odd.tools)).toBe(1);
    expect(odd.calls).toEqual([...READS, 'quit']);
    expect(odd.said.at(-1)).toMatch(/answered 403.*Quit it from its tray icon/);
    const stuck = fakeUpdate({ running: RUNNING, gone: false });
    expect(await runUpdate(stuck.tools)).toBe(1);
    expect(stuck.calls).toEqual([...READS, 'quit', 'wait']);
  });
});

describe('npm run update', () => {
  it('with ARIADNE running: quits it, waits for it to go, pulls, sets up, then starts it again', async () => {
    const t = fakeUpdate({ running: RUNNING });
    expect(await runUpdate(t.tools)).toBe(0);
    expect(t.calls).toEqual([...READS, 'quit', 'wait', 'git pull --ff-only', 'setup', 'start']);
    expect(t.said).toContain('Quitting ARIADNE…');
    expect(t.said.at(-1)).toBe('Starting ARIADNE again.');
  });

  it('with ARIADNE not running: pulls and sets up, and starts nothing', async () => {
    const t = fakeUpdate();
    expect(await runUpdate(t.tools)).toBe(0);
    expect(t.calls).toEqual([...READS, 'quit', 'git pull --ff-only', 'setup']);
  });

  it('whose pull fails says so, and starts nothing', async () => {
    const t = fakeUpdate({ running: RUNNING, pull: { code: 128, stdout: '', stderr: 'fatal: Not possible to fast-forward, aborting.\n' } });
    expect(await runUpdate(t.tools)).toBe(1);
    expect(t.calls).toEqual([...READS, 'quit', 'wait', 'git pull --ff-only']);
    expect(t.said.at(-1)).toMatch(/^git pull --ff-only failed: fatal: Not possible to fast-forward.*start it from the Start menu/);
  });

  it('whose setup fails says so, and starts nothing', async () => {
    const t = fakeUpdate({ running: RUNNING, setup: 1 });
    expect(await runUpdate(t.tools)).toBe(1);
    expect(t.calls).toEqual([...READS, 'quit', 'wait', 'git pull --ff-only', 'setup']);
    expect(t.said.at(-1)).toMatch(/^Setup failed.*start it from the Start menu/);
  });
});

describe('changedFiles', () => {
  it("reads git status --porcelain's paths, keeping a first line's leading space", () => {
    expect(changedFiles(' M a.ts\nA  b.ts\r\n?? c/\n')).toEqual(['a.ts', 'b.ts', 'c/']);
    expect(changedFiles('')).toEqual([]);
  });
});

describe('controlOf', () => {
  const DATA = 'D';
  const file = JSON.stringify({ port: 5000, token: 'secret', pid: 4242 });
  const tools = (over: { file?: string | null; alive?: boolean; post?: (port: number, token: string, body: string) => Promise<number> }) => {
    const posts: string[] = [];
    return {
      posts,
      t: {
        readFile: (path: string) => {
          expect(path).toBe(join(DATA, 'control.json'));
          if (over.file === null) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          return over.file ?? file;
        },
        alive: () => over.alive ?? true,
        post: async (port: number, token: string, body: string) => {
          posts.push(`${port} ${token} ${body}`);
          return over.post ? over.post(port, token, body) : 200;
        },
      },
    };
  };

  it('sends quit with the token, and gives the pid to wait on', async () => {
    const f = tools({});
    expect(await controlOf(DATA, f.t)).toEqual({ state: 'running', pid: 4242, port: 5000 });
    expect(f.posts).toEqual(['5000 secret quit']);
  });

  it('works from an older control.json with no pid', async () => {
    const f = tools({ file: JSON.stringify({ port: 5000, token: 'secret' }) });
    expect(await controlOf(DATA, f.t)).toEqual({ state: 'running', port: 5000 });
  });

  it('is not running with no control.json, its process gone, or the connection refused', async () => {
    expect(await controlOf(DATA, tools({ file: null }).t)).toEqual({ state: 'not-running' });
    const gone = tools({ alive: false });
    expect(await controlOf(DATA, gone.t)).toEqual({ state: 'not-running' });
    expect(gone.posts).toEqual([]);
    const refused = tools({ post: () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })) });
    expect(await controlOf(DATA, refused.t)).toEqual({ state: 'not-running' });
  });

  it("is an error when something answers but doesn't take quit", async () => {
    expect(await controlOf(DATA, tools({ post: async () => 403 }).t)).toEqual({ state: 'error', why: 'its control port answered 403 to quit' });
  });
});
