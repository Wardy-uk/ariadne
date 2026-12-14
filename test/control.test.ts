// The text commands, against a store and a stand-in runner that feeds events to the machine and saves the job.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { control, controlRoute } from '../src/control.js';
import { type Job, createJob } from '../src/core/job.js';
import { type JobEvent, transition } from '../src/core/machine.js';
import { type Deploy, deployer } from '../src/runner/deploy.js';
import type { Exec } from '../src/runner/exec.js';
import type { Runner } from '../src/runner/runner.js';
import { Store } from '../src/store/store.js';

const AT = '2026-12-12T10:00:00.000Z';

function setup(jobs: Job[]): { run: (line: string) => Promise<string>; store: Store } {
  const store = new Store(':memory:');
  for (const j of jobs) store.saveJob(j);
  const runner = {
    dispatch(jobId: string, event: JobEvent): string | null {
      const job = store.getJob(jobId);
      if (!job) return `no job ${jobId}`;
      const t = transition(job, event, AT);
      if (t.rejected !== null) return t.rejected;
      store.saveJob(t.job);
      return null;
    },
  } as unknown as Runner;
  return { run: control(runner, store, () => {}), store };
}

const job = (id: string, over: Partial<Job> = {}): Job => ({
  ...createJob({ id, request: `request ${id}`, kind: 'build', repoPath: 'C:/r/scratch', baseBranch: 'main' }, AT),
  ...over,
});
const merged = (id: string): Job => job(id, { stage: 'done', prUrl: `https://x/pr/${id}` });
const openPr = (id: string): Job => job(id, { stage: 'done', prUrl: `https://x/pr/${id}`, closed: { reason: 'cancelled by Nick' } });

describe('ctl deploy', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'work-loop-ctl-deploy-'));
    writeFileSync(
      join(dir, 'repos.json'),
      JSON.stringify({
        'C:/r/neuro': { name: 'neuro', deploy: { deployedSha: { command: 'git rev-parse HEAD' }, steps: [{ name: 'a', type: 'run', command: 'x' }] } },
        'C:/r/tally': { name: 'tally' },
      }),
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** control() with a real deployer whose exec and fetch fail the test if anything runs. */
  function withDeployer(): { run: (line: string) => Promise<string>; ran: string[] } {
    const ran: string[] = [];
    const exec: Exec = async (file, args) => {
      ran.push(`${file} ${args.join(' ')}`);
      return { code: 1, stdout: '', stderr: '' };
    };
    const fetchNothing = (async () => {
      ran.push('fetch');
      throw new Error('no HTTP here');
    }) as typeof fetch;
    const store = new Store(':memory:');
    const run = control({} as Runner, store, () => {}, undefined, undefined, deployer({ exec, fetch: fetchNothing, dataDir: dir, appData: undefined }));
    return { run, ran };
  }

  it.each([
    ['deploy', 'usage: deploy <repo> <sha> [--dry-run]'],
    ['deploy neuro', 'usage: deploy <repo> <sha> [--dry-run]'],
    ['deploy neuro --dry-run', 'usage: deploy <repo> <sha> [--dry-run]'],
    ['deploy nowhere abcdef1 --dry-run', 'no repo called nowhere in repos.json'],
    ['deploy tally abcdef1', 'tally has no deploy recipe in repos.json'],
    ['deploy neuro not-a-sha', "usage: deploy <repo> <sha> [--dry-run] (not-a-sha isn't a commit's sha)"],
  ])('%s: one line, and nothing runs', async (line, answer) => {
    const { run, ran } = withDeployer();
    expect(await run(line)).toBe(answer);
    expect(ran).toEqual([]);
  });

  it('is in the command list', async () => {
    const { run } = withDeployer();
    expect(await run('nonsense')).toContain('deploy');
  });

  it("passes the repo, sha and --dry-run on; with no stream, the step lines come back before the deploy's last lines", async () => {
    const seen: unknown[] = [];
    const fake: Deploy = async (repo, sha, dryRun, say) => {
      seen.push([repo, sha, dryRun]);
      say('would run   one');
      return 'dry run: nothing was changed\nlog: x.log';
    };
    const run = control({} as Runner, new Store(':memory:'), () => {}, undefined, undefined, fake);
    expect(await run('deploy neuro abcdef1 --dry-run')).toBe('would run   one\ndry run: nothing was changed\nlog: x.log');
    expect(seen).toEqual([['neuro', 'abcdef1', true]]);
  });

  it('streams each line to the ctl client as it is said, before the deploy ends', async () => {
    let release = (): void => {};
    const gate = new Promise<void>((r) => (release = r));
    const route = controlRoute('t0ken', async (_line, say) => {
      say('ran one');
      await gate;
      say('ran two');
      return 'deployed neuro at abcdef1\nlog: x.log';
    });
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (d: Buffer) => (body += d.toString()));
      req.on('end', () => route(req, res, body) || res.writeHead(404).end());
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const port = (server.address() as AddressInfo).port;
      const chunks: string[] = [];
      let firstChunk = (): void => {};
      const first = new Promise<void>((r) => (firstChunk = r));
      const done = new Promise<void>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path: '/control', method: 'POST', headers: { 'x-work-loop-token': 't0ken' } }, (res) => {
          res.setEncoding('utf8');
          res.on('data', (c: string) => {
            chunks.push(c);
            firstChunk();
          });
          res.on('end', resolve);
        });
        req.on('error', reject);
        req.end('deploy neuro abcdef1');
      });
      await first;
      // The first step's line is here while the deploy is still running.
      expect(chunks.join('')).toBe('ran one\n');
      release();
      await done;
      expect(chunks.join('')).toBe('ran one\nran two\ndeployed neuro at abcdef1\nlog: x.log');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe('ctl jobs and clear', () => {
  it('jobs leaves out a cleared job; jobs --all lists it, marked cleared', async () => {
    const { run } = setup([merged('job-a'), job('job-b', { stage: 'done', cleared: { at: AT, auto: false } }), job('job-c', { stage: 'done', cleared: { at: AT, auto: true } })]);
    const jobs = await run('jobs');
    expect(jobs).toContain('job-a');
    expect(jobs).not.toContain('job-b');
    expect(jobs).not.toContain('job-c');
    const all = await run('jobs --all');
    expect(all).toContain('job-a');
    expect(all).toContain(`job-b  done`);
    expect(all).toContain(`cleared ${AT}\n`);
    expect(all).toContain(`cleared ${AT} (auto)`);
  });

  it('clear <job> clears a done job, which then shows only under jobs --all', async () => {
    const { run, store } = setup([merged('job-a')]);
    expect(await run('clear job-a')).toContain('cleared job-a');
    expect(store.getJob('job-a')?.cleared).toEqual({ at: AT, auto: false });
    expect(await run('jobs')).toBe('no jobs');
    expect(await run('jobs --all')).toContain('job-a');
    expect(await run('clear job-a')).toBe('it is already cleared');
  });

  it('clear <job> on an open PR prints the question and changes nothing; --anyway clears it', async () => {
    const { run, store } = setup([openPr('job-a')]);
    const asked = await run('clear job-a');
    expect(asked).toContain('its PR is still open: clear anyway?');
    expect(asked).toContain('clear job-a --anyway');
    expect(store.getJob('job-a')?.cleared).toBeNull();
    expect(await run('clear job-a --anyway')).toContain('cleared job-a');
    expect(store.getJob('job-a')?.cleared).not.toBeNull();
  });

  it('clear --done clears every done job it can and lists the rest with why', async () => {
    const { run, store } = setup([merged('job-a'), merged('job-b'), openPr('job-c'), job('job-d', { stage: 'building' })]);
    const out = await run('clear --done');
    expect(out).toContain('cleared 2 done job(s)');
    expect(out).toContain('job-c (request job-c): its PR is still open: clear anyway?');
    expect(out).not.toContain('job-d');
    expect(store.allJobs().filter((j) => j.cleared !== null).map((j) => j.id).sort()).toEqual(['job-a', 'job-b']);
    // Every record is still there.
    expect(store.allJobs().map((j) => j.id).sort()).toEqual(['job-a', 'job-b', 'job-c', 'job-d']);
  });

  it('refuses a job that is not done', async () => {
    const { run } = setup([job('job-d', { stage: 'building' })]);
    expect(await run('clear job-d')).toBe('only a done job can be cleared');
  });
});

describe('ctl size (the too-big card)', () => {
  const waiting = (id: string): Job => job(id, { stage: 'understanding', step: 'understand', waiting: { kind: 'size-limit', after: 'understand', breaches: [], reason: { summary: 's', limit: 'more than one repo' } } });

  it('carry-on is recorded as the Setup-confirmed Jira account, else "you"', async () => {
    const a = setup([waiting('job-a')]);
    expect(await a.run('size job-a carry-on')).toBe('ok');
    expect(a.store.getJob('job-a')?.sizeOverrides?.[0]).toMatchObject({ by: 'you', after: 'understand' });
    const b = setup([waiting('job-b')]);
    b.store.confirmAccount({ tool: 'twg', id: 'acc-1', name: 'Nick Ward', login: 'n@example.test', at: AT });
    expect(await b.run('size job-b carry-on')).toBe('ok');
    expect(b.store.getJob('job-b')?.sizeOverrides?.[0]).toMatchObject({ by: 'Nick Ward', after: 'understand' });
  });

  it('handoff ends the job handed off, and is the only word that does', async () => {
    const a = setup([waiting('job-a')]);
    expect(await a.run('size job-a handoff')).toBe('ok');
    expect(a.store.getJob('job-a')?.outcome?.kind).toBe('handoff');
    expect(await a.run('size job-a nonsense')).toBe('usage: size <job> handoff|carry-on');
  });
});
