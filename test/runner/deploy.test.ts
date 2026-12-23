// Deploys end to end: a scratch git repo with an origin (trunk `live`, as neuro's), a fake ssh and fake shell for the
// remote and build commands, and local HTTP servers standing in for Netlify's API, the site and the version URL.

import { execFileSync } from '../helpers/proc.mjs';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type IncomingHttpHeaders, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeployRecipe, DeployStep } from '../../src/core/deploy.js';
import { type Job, createJob } from '../../src/core/job.js';
import { type DeployRun, type DeployTools, RESTART_ONLY_IN_APP, deployLogOf, deployer, deploysDir, preflightDeploy, runDeploy } from '../../src/runner/deploy.js';
import { type Exec, type ExecResult, exec as realExec } from '../../src/runner/exec.js';
import { loadRepoConfig } from '../../src/runner/repos.js';

// Each deploy runs git a dozen times: slow on Windows.
vi.setConfig({ testTimeout: 30_000 });

const NEURO = JSON.parse(readFileSync('test/fixtures/neuro-deploy.json', 'utf8')) as DeployRecipe;
const TOKEN = 'nfp_FAKEtoken_d3pl0y_0123456789abcdef';
const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });

let root: string;
let repo: string;
let dataDir: string;
let appData: string;
/** The commit live before each deploy: local live, origin/live and the fake pi5's HEAD. */
let base: string;
let servers: Server[];
let branches: number;

const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();

/** The refusal for local commits origin lacks: the old words first, then what the commits are. */
const OWN_COMMIT_REFUSAL = /the local live has 1 commit origin\/live doesn't: push or move it first \([0-9a-f]{7} "[^"]+", [^,]+, [^;)]+/;

function write(path: string, text: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-deploy-'));
  repo = join(root, 'repo');
  dataDir = join(root, 'data');
  appData = join(root, 'appdata');
  mkdirSync(repo);
  mkdirSync(dataDir);
  mkdirSync(join(appData, 'netlify', 'Config'), { recursive: true });
  writeFileSync(join(appData, 'netlify', 'Config', 'config.json'), JSON.stringify({ userId: 'u1', users: { u1: { id: 'u1', auth: { token: TOKEN } } } }));
  git('init', '-q', '-b', 'live');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  git('config', 'core.autocrlf', 'false');
  for (const f of ['frontend/a.js', 'vesta/a.jsx', 'shared/a.cjs', 'backend/routes/a.js', 'docs/a.md']) write(f, 'start\n');
  git('add', '.');
  git('commit', '-q', '-m', 'start');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'live', join(root, 'origin.git')]);
  git('remote', 'add', 'origin', join(root, 'origin.git'));
  git('push', '-q', 'origin', 'live');
  git('fetch', '-q', 'origin');
  base = git('rev-parse', 'HEAD');
  servers = [];
  branches = 0;
});

afterEach(() => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** A commit that changes `files`, merged on origin/live and fetched; the local live stays where it was. */
function landed(files: string[]): string {
  git('checkout', '-q', '-b', `change-${branches++}`, 'live');
  for (const f of files) write(f, `changed ${branches}\n`);
  git('add', '.');
  git('commit', '-q', '-m', 'change');
  const sha = git('rev-parse', 'HEAD');
  git('push', '-q', 'origin', 'HEAD:live');
  git('checkout', '-q', 'live');
  git('fetch', '-q', 'origin');
  return sha;
}

interface Hit {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/** A local HTTP server; `handle` answers each request, and every request is kept in `hits`. */
async function serve(handle: (h: Hit, res: ServerResponse, n: number) => void): Promise<{ url: string; hits: Hit[] }> {
  const hits: Hit[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const hit = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) };
      hits.push(hit);
      handle(hit, res, hits.length);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits };
}

interface Call {
  file: string;
  args: string[];
  /** For ssh and the shell: the command line as the host or shell gets it. */
  command?: string;
}

/**
 * git runs for real; ssh and the shell go to `remote`, which answers like pi5 or a build would. `realShell` runs
 * shell commands for real too.
 */
function fakeExec(remote: (command: string, host: string | null) => ExecResult | Promise<ExecResult>, calls: Call[], realShell = false): Exec {
  return async (file, args, opts) => {
    if (file === 'git') {
      calls.push({ file, args });
      return realExec(file, args, opts);
    }
    if (file === 'ssh') {
      const command = args[args.length - 1] as string;
      calls.push({ file, args, command });
      return remote(command, args[args.length - 2] as string);
    }
    if (file === 'cmd.exe' || file === 'sh') {
      const command = file === 'sh' ? (args[1] as string) : (args[3] as string).slice(1, -1);
      calls.push({ file, args, command });
      return realShell ? realExec(file, args, opts) : remote(command, null);
    }
    throw new Error(`unexpected program ${file}`);
  };
}

/** pi5 as neuro's recipe meets it: HEAD at `live`, then at `<sha>` once merged. Any other command succeeds. */
function pi5(sha: string, live = (): string => base): (command: string) => ExecResult {
  return (command) => {
    if (command === NEURO.deployedSha.command) return ok(`${live()}\n`);
    if (command.includes('git log --oneline -1 --abbrev=40')) return ok(`${sha} change\n`);
    return ok('');
  };
}

function setRecipe(deploy: DeployRecipe): void {
  writeFileSync(join(dataDir, 'repos.json'), JSON.stringify({ [repo.replace(/\\/g, '/')]: { name: 'neuro', trunk: 'live', deploy } }));
}

/** neuro's recipe, with the version check pointed at a local server. */
function neuroAt(versionUrl: string, withinSeconds = 60): DeployRecipe {
  return {
    ...NEURO,
    steps: NEURO.steps.map((s): DeployStep => (s.type === 'check-url' ? { ...s, url: versionUrl, withinSeconds } : s)),
  };
}

/** A recipe whose live commit comes from the fake pi5. */
const recipe = (...steps: DeployStep[]): DeployRecipe => ({ deployedSha: NEURO.deployedSha, steps });

function tools(exec: Exec, extra: Partial<DeployTools> = {}): DeployTools & { elapsed: () => number } {
  let now = 0;
  return {
    exec,
    fetch,
    dataDir,
    appData,
    clock: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    everyMs: 15_000,
    now: () => new Date(2026, 11, 12, 14, 5, 0),
    elapsed: () => now,
    ...extra,
  };
}

async function deploy(t: DeployTools, sha: string, dryRun = false): Promise<{ lines: string[]; out: string; log: string }> {
  const lines: string[] = [];
  const out = await deployer(t)('neuro', sha, dryRun, (l) => lines.push(l));
  const logFile = /^log: (.+)$/m.exec(out)?.[1] ?? '';
  return { lines, out, log: logFile ? readFileSync(logFile, 'utf8') : '' };
}

/** Each step's decision from its line: `run`, `skip` or `fail`, by step name. */
function decisions(lines: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const l of lines) {
    const m = /^(?:would (run|skip|fail) +|(ran|skipped|failed) )([^:]+?)(?:: .*)?$/.exec(l);
    if (!m?.[3]) continue;
    const word = m[1] ?? m[2];
    out[m[3]] = word === 'ran' ? 'run' : word === 'skipped' ? 'skip' : word === 'failed' ? 'fail' : (word as string);
  }
  return out;
}

const ALWAYS = { 'fast-forward live': 'run', 'push to pi5': 'run', 'merge on pi5': 'run', 'check pi5 HEAD': 'run', 'check live version': 'run' };
const NONE = { 'build frontend on pi5': 'skip', 'build vesta': 'skip', 'upload vesta to Netlify': 'skip', 'restart backend': 'skip' };

describe("when, through a dry run of neuro's recipe", () => {
  it.each([
    ['frontend only', ['frontend/x.js'], { 'build frontend on pi5': 'run' }],
    ['vesta only', ['vesta/x.jsx'], { 'build vesta': 'run', 'upload vesta to Netlify': 'run' }],
    ['shared', ['shared/x.cjs'], { 'build vesta': 'run', 'upload vesta to Netlify': 'run', 'restart backend': 'run' }],
    ['backend', ['backend/routes/x.js'], { 'restart backend': 'run' }],
    ['a backend test only', ['backend/routes/x.test.js'], {}],
    ['docs only', ['docs/x.md'], {}],
  ])('%s', async (_name, files, runs) => {
    const sha = landed(files);
    const version = await serve((_h, res) => res.end('{}'));
    setRecipe(neuroAt(`${version.url}/version.json`));
    const { lines } = await deploy(tools(fakeExec(pi5(sha), [])), sha, true);
    expect(decisions(lines)).toEqual({ ...ALWAYS, ...NONE, ...runs });
    expect(lines).toContain(`live is ${base.slice(0, 7)}; 1 file changed since`);
    // A skipped step says why.
    for (const l of lines.filter((x) => x.startsWith('would skip'))) expect(l).toMatch(/: nothing under .+ changed/);
  });
});

describe('the live commit (<from>)', () => {
  it('is read once, and every when is decided against that first answer', async () => {
    const sha = landed(['frontend/x.js']);
    const version = await serve((_h, res) => res.end(`{"build":"${sha.slice(0, 7)}"}`));
    setRecipe(neuroAt(`${version.url}/version.json`));
    let asked = 0;
    // pi5's HEAD moves once merged: a second ask would answer <sha>, and nothing would seem to have changed.
    const calls: Call[] = [];
    const remote = (command: string): ExecResult => {
      if (command === NEURO.deployedSha.command) return ok(`${asked++ === 0 ? base : sha}\n`);
      if (command.includes('npm run build')) return ok('built 42 modules\n');
      return pi5(sha)(command);
    };
    const { lines, out, log } = await deploy(tools(fakeExec(remote, calls)), sha);
    expect(asked).toBe(1);
    expect(decisions(lines)).toEqual({ ...ALWAYS, ...NONE, 'build frontend on pi5': 'run' });
    expect(lines.at(-1)).toBe('ran check live version');
    expect(out).toContain(`deployed neuro at ${sha.slice(0, 7)}`);
    expect(git('rev-parse', 'live')).toBe(sha);
    // The full output of every step is in the log, which the last line names.
    expect(out.split('\n').at(-1)).toMatch(/^log: .+[\\/]deploys[\\/]neuro-20261212-140500-[0-9a-f]{7}\.log$/);
    expect(log).toContain(`git push pi5:/mnt/data/nuero ${sha}:refs/remotes/laptop/main`);
    expect(log).toContain('built 42 modules');
    expect(log).toContain('ssh pi5 cd /mnt/data/nuero/frontend && PATH=/home/nickw/.nvm/versions/node/v22.22.2/bin:$PATH npm run build');
    // ssh gets the remote command as one argument, with no local shell.
    expect(calls.find((c) => c.command?.includes('pm2'))).toBeUndefined();
    expect(calls.find((c) => c.command?.includes('npm run build'))?.args).toEqual([
      '-n',
      '-o',
      'BatchMode=yes',
      'pi5',
      'cd /mnt/data/nuero/frontend && PATH=/home/nickw/.nvm/versions/node/v22.22.2/bin:$PATH npm run build',
    ]);
  });

  it.each([
    ['an answer that is not a sha', 'fatal: no such repo', /^failed deployedSha: its answer "fatal: no such repo" isn't a 40-character commit sha$/],
    ['a sha the repo does not have', 'f'.repeat(40), /^failed deployedSha: the live commit fffffff isn't in /],
  ])('stops before step 1 on %s', async (_name, answer, line) => {
    const sha = landed(['frontend/x.js']);
    setRecipe(neuroAt('http://127.0.0.1:9/version.json'));
    const calls: Call[] = [];
    const { lines, out } = await deploy(tools(fakeExec((c) => (c === NEURO.deployedSha.command ? ok(answer) : ok('')), calls)), sha);
    expect(lines.at(-1)).toMatch(line);
    expect(lines.some((l) => /^(ran|skipped) /.test(l))).toBe(false);
    expect(out).toContain('stopped before step 1');
    expect(calls.filter((c) => c.file !== 'git').map((c) => c.command)).toEqual([NEURO.deployedSha.command]);
    expect(git('rev-parse', 'live')).toBe(base);
  });
});

describe('a failing step', () => {
  it('stops the deploy: the steps after it never run', async () => {
    const version = await serve((_h, res) => res.end('ok'));
    setRecipe(
      recipe(
        { name: 'one', type: 'run', command: 'echo one' },
        { name: 'two', type: 'ssh', host: 'pi5', command: 'exit 3' },
        { name: 'three', type: 'run', command: 'echo three' },
        { name: 'four', type: 'check-url', url: `${version.url}/v` },
      ),
    );
    const calls: Call[] = [];
    const remote = (c: string): ExecResult => (c === 'exit 3' ? { code: 3, stdout: '', stderr: 'boom\n' } : pi5(base)(c));
    const { lines, out } = await deploy(tools(fakeExec(remote, calls)), base);
    expect(lines.slice(-2)).toEqual(['ran one', 'failed two: exit 3: boom']);
    expect(calls.some((c) => c.command === 'echo three')).toBe(false);
    expect(version.hits).toHaveLength(0);
    expect(out).toContain('stopped at two: nothing after it ran');
  });

  it("fails a step whose output doesn't show its expect text, even when it exits 0", async () => {
    setRecipe(recipe({ name: 'check HEAD', type: 'ssh', host: 'pi5', command: 'git log --oneline -1', expect: '<sha>' }, { name: 'after', type: 'run', command: 'echo after' }));
    const calls: Call[] = [];
    const remote = (c: string): ExecResult => (c === NEURO.deployedSha.command ? ok(base) : ok('0123abc an older commit\n'));
    const { lines } = await deploy(tools(fakeExec(remote, calls)), base);
    expect(lines.at(-1)).toBe(`failed check HEAD: its output doesn't show ${base} (it was "0123abc an older commit")`);
    expect(calls.some((c) => c.command === 'echo after')).toBe(false);
  });

  it('runs a run step through the real shell in the repo, with the placeholders filled in', async () => {
    setRecipe(recipe({ name: 'echo', type: 'run', command: 'git rev-parse --short=7 HEAD', expect: '<sha7>' }));
    const { lines } = await deploy(tools(fakeExec(pi5(base), [], true)), base);
    expect(lines.at(-1)).toBe('ran echo');
  });
});

describe('ff-trunk', () => {
  const only = (): void => setRecipe(recipe({ name: 'fast-forward live', type: 'ff-trunk' }, { name: 'after', type: 'run', command: 'echo after' }));

  it("refuses a sha that isn't on origin/live, leaving live where it was", async () => {
    git('checkout', '-q', '-b', 'side');
    write('frontend/side.js', 'x\n');
    git('add', '.');
    git('commit', '-q', '-m', 'side');
    const sha = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'live');
    only();
    const { lines } = await deploy(tools(fakeExec(pi5(sha), [])), sha);
    expect(lines.at(-1)).toBe(`failed fast-forward live: ${sha.slice(0, 7)} isn't on origin/live`);
    expect(git('rev-parse', 'live')).toBe(base);
  });

  it('stops when the local live has a commit of its own', async () => {
    const sha = landed(['frontend/x.js']);
    write('docs/mine.md', 'local\n');
    git('add', '.');
    git('commit', '-q', '-m', 'mine');
    const mine = git('rev-parse', 'HEAD');
    only();
    const { lines } = await deploy(tools(fakeExec(pi5(sha), [])), sha);
    expect(lines.at(-1)).toMatch(OWN_COMMIT_REFUSAL);
    expect(lines.at(-1)).toContain('"mine"');
    expect(git('rev-parse', 'live')).toBe(mine);
  });

  it("refuses when live isn't checked out", async () => {
    const sha = landed(['frontend/x.js']);
    git('checkout', '-q', '-b', 'elsewhere');
    only();
    const { lines } = await deploy(tools(fakeExec(pi5(sha), [])), sha);
    expect(lines.at(-1)).toBe('failed fast-forward live: the checkout has elsewhere checked out, not live');
    expect(git('rev-parse', 'live')).toBe(base);
  });

  it('fast-forwards live and HEAD to a sha ahead on origin/live', async () => {
    const sha = landed(['frontend/x.js']);
    only();
    const { lines } = await deploy(tools(fakeExec(pi5(sha), [])), sha);
    expect(lines.slice(-2)).toEqual(['ran fast-forward live', 'ran after']);
    expect(git('rev-parse', 'live')).toBe(sha);
    expect(git('rev-parse', 'HEAD')).toBe(sha);
  });

  it('names the files when local changes in the checkout stop the fast-forward, never git\'s "Aborting"', async () => {
    // mistakes.md is tracked live, changed again on origin, and edited (uncommitted) in the checkout: D20's deploy.
    landed(['.claude/memory/mistakes.md']);
    git('merge', '-q', '--ff-only', 'origin/live');
    const sha = landed(['.claude/memory/mistakes.md']);
    write('.claude/memory/mistakes.md', 'a note Nick has not committed\n');
    only();
    const t = tools(fakeExec(pi5(sha), []));
    const { lines } = await deploy(t, sha);
    const last = lines.at(-1) ?? '';
    expect(last).toContain('failed fast-forward live: local changes in .claude/memory/mistakes.md');
    expect(last).not.toContain('Aborting');
    // The job's step line carries the same reason.
    const { outcome, steps } = await afterMerge(t, sha);
    expect(outcome.ok).toBe(false);
    expect(steps.find(([, state]) => state === 'failed')?.[2]).toContain('local changes in .claude/memory/mistakes.md');
    expect(readFileSync(join(repo, '.claude/memory/mistakes.md'), 'utf8')).toBe('a note Nick has not committed\n');
  });

  it("carries on when the local live already has the job's commit, because another merge was deployed first", async () => {
    // Two jobs merge close together. The second one's deploy fast-forwarded live past the first's merge commit, so the
    // first's own deploy finds live ahead of its sha. Its commit is in live, so there is nothing to fast-forward.
    const first = landed(['frontend/x.js']);
    git('merge', '-q', '--ff-only', first);
    const second = landed(['frontend/y.js']);
    git('merge', '-q', '--ff-only', second);
    only();
    const { lines } = await deploy(tools(fakeExec(pi5(first), [])), first);
    expect(lines.slice(-2)).toEqual(['ran fast-forward live', 'ran after']);
    expect(lines).toContain(`live is already at ${second.slice(0, 7)}, which has ${first.slice(0, 7)} in it: deploying ${second.slice(0, 7)}`);
    expect(git('rev-parse', 'live')).toBe(second);
  });

  it("doesn't go on with the tip when the local live has a commit origin doesn't", async () => {
    const first = landed(['frontend/x.js']);
    git('merge', '-q', '--ff-only', first);
    write('docs/mine.md', 'local\n');
    git('add', '.');
    git('commit', '-q', '-m', 'mine');
    only();
    const { lines } = await deploy(tools(fakeExec(pi5(first), [])), first);
    expect(lines.at(-1)).toMatch(OWN_COMMIT_REFUSAL);
  });

  it('still says a sha is not on origin/live when live is past it and it was never merged there', async () => {
    git('checkout', '-q', '-b', 'side');
    write('frontend/side.js', 'x\n');
    git('add', '.');
    git('commit', '-q', '-m', 'side');
    const stray = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'live');
    landed(['frontend/x.js']);
    git('merge', '-q', '--ff-only', 'origin/live');
    only();
    const { lines } = await deploy(tools(fakeExec(pi5(stray), [])), stray);
    expect(lines.at(-1)).toBe(`failed fast-forward live: ${stray.slice(0, 7)} isn't on origin/live`);
  });

  it('fetches first, so a commit merged on the remote since the last fetch is found', async () => {
    const sha = landed(['frontend/x.js']);
    git('update-ref', '-d', 'refs/remotes/origin/live');
    git('update-ref', 'refs/remotes/origin/live', base);
    only();
    const { lines } = await deploy(tools(fakeExec(pi5(sha), [])), sha);
    expect(lines.at(-1)).toBe('ran after');
    expect(git('rev-parse', 'live')).toBe(sha);
  });
});

describe('check-url', () => {
  const check = (url: string): void => setRecipe(recipe({ name: 'version', type: 'check-url', url, contains: '<sha7>', withinSeconds: 60 }));

  it('tries again after a 404, and passes once it answers 200 with the text', async () => {
    const site = await serve((_h, res, n) => (n === 1 ? res.writeHead(404).end('not yet') : res.end(`{"build":"${base.slice(0, 7)}"}`)));
    check(`${site.url}/version.json`);
    const { lines } = await deploy(tools(fakeExec(pi5(base), [])), base);
    expect(lines.at(-1)).toBe('ran version');
    expect(site.hits).toHaveLength(2);
  });

  it('fails at its time limit when 200 never has the text', async () => {
    const site = await serve((_h, res) => res.end('{"build":"0000000"}'));
    check(`${site.url}/version.json`);
    const t = tools(fakeExec(pi5(base), []));
    const { lines } = await deploy(t, base);
    expect(lines.at(-1)).toBe(`failed version: ${site.url}/version.json answered 200 without ${base.slice(0, 7)}, still after 60 s`);
    expect(t.elapsed()).toBe(60_000);
    expect(site.hits.length).toBeGreaterThan(2);
  });

  it('fails at its time limit when the status is never 200', async () => {
    const site = await serve((_h, res) => res.writeHead(500).end(base.slice(0, 7)));
    check(`${site.url}/version.json`);
    const { lines } = await deploy(tools(fakeExec(pi5(base), [])), base);
    expect(lines.at(-1)).toBe(`failed version: ${site.url}/version.json answered 500, still after 60 s`);
  });
});

/** The entries of a zip, by name, from its central directory. */
function unzip(zip: Buffer): Map<string, Buffer> {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const out = new Map<string, Buffer>();
  let p = zip.readUInt32LE(end + 16);
  for (let i = 0; i < zip.readUInt16LE(end + 10); i++) {
    expect(zip.readUInt32LE(p)).toBe(0x02014b50);
    const size = zip.readUInt32LE(p + 20);
    const nameLength = zip.readUInt16LE(p + 28);
    const at = zip.readUInt32LE(p + 42);
    const name = zip.subarray(p + 46, p + 46 + nameLength).toString('utf8');
    const start = at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28);
    out.set(name, inflateRawSync(zip.subarray(start, start + size)));
    p += 46 + nameLength + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
  }
  return out;
}

describe('netlify', () => {
  function built(): void {
    write('vesta/dist/index.html', '<script src="/assets/index-abc.js"></script>\n');
    write('vesta/dist/assets/index-abc.js', 'console.log("vesta")\n');
    write('vesta/dist/assets/fonts/a.woff2', 'font\n');
  }

  /** Netlify's API and the live site on one local server: the deploy is processing once, then ready. */
  async function netlifyServer(opts: { post?: (h: Hit, res: ServerResponse) => boolean; asset?: number } = {}): Promise<{ url: string; hits: Hit[] }> {
    let looks = 0;
    const s = await serve((h, res) => {
      if (h.method === 'POST' && h.url === '/api/v1/sites/site-1/deploys') {
        if (opts.post?.(h, res)) return;
        return res.end(JSON.stringify({ id: 'd1', state: 'uploaded' }));
      }
      if (h.method === 'GET' && h.url === '/api/v1/deploys/d1') {
        looks++;
        return res.end(JSON.stringify({ id: 'd1', state: looks === 1 ? 'processing' : 'ready', ssl_url: `${s.url}/live` }));
      }
      if (h.url === '/live/assets/index-abc.js') return res.writeHead(opts.asset ?? 200).end('console.log("vesta")');
      res.writeHead(404).end();
    });
    return s;
  }

  const upload = (s: { url: string }): DeployRecipe =>
    recipe({ name: 'upload', type: 'netlify', folder: 'vesta/dist', site: 'site-1', check: 'assets/index-*.js' }, { name: 'after', type: 'run', command: 'echo after' });

  it('uploads a zip with / names and the Bearer token, waits for ready, then checks the asset', async () => {
    built();
    const s = await netlifyServer();
    setRecipe(upload(s));
    const { lines } = await deploy(tools(fakeExec(pi5(base), []), { netlifyApi: `${s.url}/api/v1` }), base);
    expect(lines.slice(-2)).toEqual(['ran upload', 'ran after']);
    const post = s.hits.find((h) => h.method === 'POST');
    expect(post?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(post?.headers['content-type']).toBe('application/zip');
    const zip = post?.body ?? Buffer.alloc(0);
    expect(zip.subarray(0, 2).toString()).toBe('PK');
    const entries = unzip(zip);
    expect([...entries.keys()]).toEqual(['assets/fonts/a.woff2', 'assets/index-abc.js', 'index.html']);
    expect([...entries.keys()].some((n) => n.includes('\\'))).toBe(false);
    expect(entries.get('assets/index-abc.js')?.toString()).toBe('console.log("vesta")\n');
    expect(s.hits.map((h) => `${h.method} ${h.url}`)).toEqual([
      'POST /api/v1/sites/site-1/deploys',
      'GET /api/v1/deploys/d1',
      'GET /api/v1/deploys/d1',
      'GET /live/assets/index-abc.js',
    ]);
  });

  it("fails unless the checked file answers 200 once it's ready", async () => {
    built();
    const s = await netlifyServer({ asset: 404 });
    setRecipe(upload(s));
    const { lines } = await deploy(tools(fakeExec(pi5(base), []), { netlifyApi: `${s.url}/api/v1` }), base);
    expect(lines.at(-1)).toBe(`failed upload: ${s.url}/live/assets/index-abc.js answered 404`);
  });

  it("fails when check doesn't name exactly one built file", async () => {
    built();
    write('vesta/dist/assets/index-def.js', 'two\n');
    const s = await netlifyServer();
    setRecipe(upload(s));
    const { lines } = await deploy(tools(fakeExec(pi5(base), []), { netlifyApi: `${s.url}/api/v1` }), base);
    expect(lines.at(-1)).toBe('failed upload: check assets/index-*.js matches 2 files in vesta/dist, not one');
    expect(s.hits).toHaveLength(0);
  });
});

describe('the Netlify token', () => {
  const shown = (r: { lines: string[]; out: string; log: string }): string => [...r.lines, r.out, r.log].join('\n');

  it('is in neither the output nor the log on success, even when Netlify echoes it', async () => {
    write('vesta/dist/assets/index-abc.js', 'x\n');
    let looks = 0;
    const s = await serve((h, res) => {
      if (h.method === 'POST') return res.end(JSON.stringify({ id: 'd1', state: 'uploaded', echo: h.headers.authorization }));
      if (h.url === '/api/v1/deploys/d1') return res.end(JSON.stringify({ id: 'd1', state: looks++ ? 'ready' : 'processing', ssl_url: `${s.url}/live`, echo: h.headers.authorization }));
      res.end('x');
    });
    setRecipe(recipe({ name: 'upload', type: 'netlify', folder: 'vesta/dist', site: 'site-1', check: 'assets/index-*.js' }));
    const r = await deploy(tools(fakeExec(pi5(base), []), { netlifyApi: `${s.url}/api/v1` }), base);
    expect(r.lines.at(-1)).toBe('ran upload');
    expect(r.log).toContain('"echo":"Bearer [hidden]"');
    expect(shown(r)).not.toContain(TOKEN);
  });

  it('is hidden when Netlify answers 401 with the request echoed back', async () => {
    write('vesta/dist/assets/index-abc.js', 'x\n');
    const s = await serve((h, res) => res.writeHead(401).end(`{"code":401,"message":"Access Denied: bad token ${String(h.headers.authorization)}"}`));
    setRecipe(recipe({ name: 'upload', type: 'netlify', folder: 'vesta/dist', site: 'site-1', check: 'assets/index-*.js' }));
    const r = await deploy(tools(fakeExec(pi5(base), []), { netlifyApi: `${s.url}/api/v1` }), base);
    expect(r.lines.at(-1)).toBe('failed upload: Netlify answered 401: {"code":401,"message":"Access Denied: bad token Bearer [hidden]"}');
    expect(shown(r)).not.toContain(TOKEN);
  });

  it('is hidden when a run step prints it, even before the Netlify step', async () => {
    setRecipe(
      recipe(
        { name: 'leak', type: 'run', command: 'print it' },
        { name: 'leak and fail', type: 'run', command: 'print it and fail' },
        { name: 'upload', type: 'netlify', folder: 'vesta/dist', site: 'site-1', check: 'x' },
      ),
    );
    const remote = (c: string): ExecResult =>
      c === 'print it' ? ok(`token=${TOKEN}\n`) : c === 'print it and fail' ? { code: 1, stdout: '', stderr: `bad ${TOKEN}\n` } : pi5(base)(c);
    const r = await deploy(tools(fakeExec(remote, [])), base);
    expect(r.lines.slice(-2)).toEqual(['ran leak', 'failed leak and fail: exit 1: bad [hidden]']);
    expect(r.log).toContain('token=[hidden]');
    expect(shown(r)).not.toContain(TOKEN);
  });
});

describe('a dry run', () => {
  const refs = (): string =>
    [git('for-each-ref', '--format=%(refname) %(objectname)'), git('rev-parse', 'HEAD'), git('symbolic-ref', 'HEAD'), execFileSync('git', ['for-each-ref'], { cwd: join(root, 'origin.git'), encoding: 'utf8' })].join(
      '\n',
    );

  it('prints a line per step and changes nothing: only reads run, and no HTTP', async () => {
    const sha = landed(['frontend/x.js', 'vesta/x.jsx', 'backend/x.js']);
    const s = await serve((_h, res) => res.end('{}'));
    setRecipe(neuroAt(`${s.url}/version.json`));
    const before = refs();
    const calls: Call[] = [];
    const { lines, out } = await deploy(tools(fakeExec(pi5(sha), calls), { netlifyApi: `${s.url}/api/v1` }), sha, true);
    expect(lines.filter((l) => l.startsWith('would run'))).toHaveLength(NEURO.steps.length);
    expect(lines[0]).toBe(`deploy neuro ${sha.slice(0, 7)} (dry run: nothing is changed)`);
    expect(out).toContain('dry run: nothing was changed');
    expect(refs()).toBe(before);
    expect(s.hits).toHaveLength(0);
    expect(calls.filter((c) => c.file !== 'git').map((c) => c.command)).toEqual([NEURO.deployedSha.command]);
    const verbs = new Set(calls.filter((c) => c.file === 'git').map((c) => c.args[0]));
    for (const v of verbs) expect(['rev-parse', 'cat-file', 'diff', 'merge-base', 'rev-list', 'symbolic-ref', 'status']).toContain(v);
  });

  it('says what ff-trunk would refuse, and goes on listing', async () => {
    const sha = landed(['frontend/x.js']);
    git('checkout', '-q', '-b', 'elsewhere');
    setRecipe(neuroAt('http://127.0.0.1:9/version.json'));
    const { lines } = await deploy(tools(fakeExec(pi5(sha), [])), sha, true);
    expect(lines).toContain('would fail  fast-forward live: the checkout has elsewhere checked out, not live (a real deploy stops here)');
    expect(lines.at(-1)).toBe('would run   check live version');
  });

  it('says when local changes in the checkout would stop the fast-forward, and writes nothing', async () => {
    landed(['.claude/memory/mistakes.md']);
    git('merge', '-q', '--ff-only', 'origin/live');
    const sha = landed(['.claude/memory/mistakes.md', 'frontend/x.js']);
    write('.claude/memory/mistakes.md', 'a note Nick has not committed\n');
    setRecipe(neuroAt('http://127.0.0.1:9/version.json'));
    const { lines } = await deploy(tools(fakeExec(pi5(sha), [])), sha, true);
    expect(lines).toContain(
      'would fail  fast-forward live: local changes in .claude/memory/mistakes.md: commit, stash or undo them in the checkout, then Deploy now (a real deploy stops here)',
    );
    expect(readFileSync(join(repo, '.claude/memory/mistakes.md'), 'utf8')).toBe('a note Nick has not committed\n');
  });

  it("is quiet about local changes the fast-forward doesn't touch", async () => {
    const sha = landed(['frontend/x.js']);
    write('docs/notes.md', 'mine\n');
    git('add', 'docs/notes.md');
    write('scratch.txt', 'untracked\n');
    setRecipe(neuroAt('http://127.0.0.1:9/version.json'));
    const { lines } = await deploy(tools(fakeExec(pi5(sha), [])), sha, true);
    expect(lines.filter((l) => l.startsWith('would fail'))).toEqual([]);
  });

  it('says when an untracked file is where the fast-forward would put one', async () => {
    const sha = landed(['frontend/new.js']);
    git('checkout', '-q', '--detach');
    git('branch', '-q', '-f', 'live', base);
    git('checkout', '-q', 'live');
    write('frontend/new.js', 'untracked\n');
    setRecipe(neuroAt('http://127.0.0.1:9/version.json'));
    const { lines } = await deploy(tools(fakeExec(pi5(sha), [])), sha, true);
    expect(lines).toContain('would fail  fast-forward live: untracked files in the way: frontend/new.js: move them out of the checkout, then Deploy now (a real deploy stops here)');
  });

  it("refuses a sha the repo hasn't fetched, without fetching it", async () => {
    setRecipe(neuroAt('http://127.0.0.1:9/version.json'));
    const calls: Call[] = [];
    const { lines } = await deploy(tools(fakeExec(pi5(base), calls)), 'abcdef1', true);
    expect(lines.at(-1)).toContain("failed abcdef1: it isn't a commit in");
    expect(calls.some((c) => c.args[0] === 'fetch')).toBe(false);
  });
});

describe('preflightDeploy', () => {
  const preflight = (sha: string): Promise<string | null> => preflightDeploy(realExec, repo, loadRepoConfig(dataDir, repo), sha);

  it('names the files a deploy would stop on, before anyone presses Deploy now', async () => {
    landed(['.claude/memory/mistakes.md']);
    git('merge', '-q', '--ff-only', 'origin/live');
    const sha = landed(['.claude/memory/mistakes.md']);
    write('.claude/memory/mistakes.md', 'uncommitted\n');
    setRecipe(neuroAt('http://127.0.0.1:9/version.json'));
    expect(await preflight(sha)).toBe('local changes in .claude/memory/mistakes.md: commit, stash or undo them in the checkout, then Deploy now');
  });

  it('fetches first, so a commit only the remote has is judged too', async () => {
    const sha = landed(['frontend/x.js']);
    git('update-ref', '-d', 'refs/remotes/origin/live');
    setRecipe(neuroAt('http://127.0.0.1:9/version.json'));
    expect(await preflight(sha)).toBeNull();
  });

  it('says when the local live has a commit origin lacks, which also stops the deploy', async () => {
    const sha = landed(['frontend/x.js']);
    git('merge', '-q', '--ff-only', sha);
    write('docs/mine.md', 'local\n');
    git('add', '.');
    git('commit', '-q', '-m', 'mine');
    setRecipe(neuroAt('http://127.0.0.1:9/version.json'));
    expect(await preflight(sha)).toMatch(OWN_COMMIT_REFUSAL);
  });

  it('names each commit origin lacks: its sha, subject, author and age, and says a session may still be working there when it is minutes old', async () => {
    const sha = landed(['frontend/x.js']);
    git('merge', '-q', '--ff-only', sha);
    write('docs/mine.md', 'local\n');
    git('add', '.');
    git('commit', '-q', '-m', 'Heating offer: shown on the room screen first');
    const mine = git('rev-parse', '--short=7', 'HEAD');
    setRecipe(neuroAt('http://127.0.0.1:9/version.json'));
    const said = (await preflight(sha)) ?? '';
    expect(said).toContain(`push or move it first (${mine} "Heating offer: shown on the room screen first", `);
    expect(said).toMatch(/, (just now|\d+ minutes? ago); made minutes ago, so a session may still be working in this checkout\)$/);
  });

  it('an older commit has no session hint, only its age', async () => {
    const sha = landed(['frontend/x.js']);
    git('merge', '-q', '--ff-only', sha);
    write('docs/mine.md', 'local\n');
    git('add', '.');
    execFileSync('git', ['commit', '-q', '-m', 'old work'], { cwd: repo, env: { ...process.env, GIT_COMMITTER_DATE: '2026-12-20T10:00:00Z', GIT_AUTHOR_DATE: '2026-12-20T10:00:00Z' } });
    setRecipe(neuroAt('http://127.0.0.1:9/version.json'));
    const said = (await preflight(sha)) ?? '';
    expect(said).toMatch(/"old work", [^,]+, \d+ days? ago\)$/);
    expect(said).not.toContain('session');
  });

  it('says the three newest commits, and how many more', async () => {
    const sha = landed(['frontend/x.js']);
    git('merge', '-q', '--ff-only', sha);
    for (const n of [1, 2, 3, 4, 5]) {
      write(`docs/m${n}.md`, `${n}\n`);
      git('add', '.');
      git('commit', '-q', '-m', `mine ${n}`);
    }
    setRecipe(neuroAt('http://127.0.0.1:9/version.json'));
    const said = (await preflight(sha)) ?? '';
    expect(said).toContain('has 5 commits origin/live doesn');
    expect(said).toContain('"mine 5"');
    expect(said).toContain('"mine 3"');
    expect(said).not.toContain('"mine 2"');
    expect(said).toContain('and 2 more');
  });

  it('has nothing to say for a clean checkout, or a recipe with no fast-forward step', async () => {
    const sha = landed(['frontend/x.js']);
    setRecipe(neuroAt('http://127.0.0.1:9/version.json'));
    expect(await preflight(sha)).toBeNull();
    write('frontend/x.js', 'dirty\n');
    setRecipe(recipe({ name: 'one', type: 'run', command: 'echo one' }));
    expect(await preflight(sha)).toBeNull();
  });

  it("doesn't say anything it can't be sure of: an unknown sha is no reason to hold a deploy", async () => {
    setRecipe(neuroAt('http://127.0.0.1:9/version.json'));
    expect(await preflight('abcdef1abcdef1abcdef1abcdef1abcdef1abcde')).toBeNull();
  });
});

describe('deployer', () => {
  it('refuses a second deploy of a repo while one is running, and allows one after', async () => {
    setRecipe(recipe({ name: 'one', type: 'run', command: 'echo one' }));
    let release = (): void => {};
    const gate = new Promise<void>((r) => (release = r));
    let asked = (): void => {};
    const askedYet = new Promise<void>((r) => (asked = r));
    const remote = async (c: string): Promise<ExecResult> => {
      if (c === NEURO.deployedSha.command) {
        asked();
        await gate;
      }
      return pi5(base)(c);
    };
    const d = deployer(tools(fakeExec(remote, [])));
    const first = d('neuro', base, false, () => {});
    await askedYet;
    expect(await d('NEURO', base, true, () => {})).toBe('a deploy of neuro is already running: wait for it to end');
    release();
    expect(await first).toContain('deployed neuro');
    expect(await d('neuro', base, true, () => {})).toContain('dry run: nothing was changed');
  });

  it('refuses a recipe that fails its check, before anything runs', async () => {
    setRecipe({ deployedSha: NEURO.deployedSha, steps: [{ name: 'x', type: 'scp' } as unknown as DeployStep] });
    const calls: Call[] = [];
    const { lines } = await deploy(tools(fakeExec(pi5(base), calls)), base);
    expect(lines.at(-1)).toContain('failed recipe: step x has an unknown type (scp)');
    expect(calls).toHaveLength(0);
  });
});

describe('the Netlify token, cut short', () => {
  const shown = (r: { lines: string[]; out: string; log: string }): string => [...r.lines, r.out, r.log].join('\n');

  it('no part of it shows when a failing step prints it past the 200th character of its last line', async () => {
    setRecipe(
      recipe(
        { name: 'leak and fail', type: 'run', command: 'print it late and fail' },
        { name: 'upload', type: 'netlify', folder: 'vesta/dist', site: 'site-1', check: 'x' },
      ),
    );
    const remote = (c: string): ExecResult =>
      c === 'print it late and fail' ? { code: 1, stdout: '', stderr: `${'x'.repeat(175)} ${TOKEN}\n` } : pi5(base)(c);
    const r = await deploy(tools(fakeExec(remote, [])), base);
    expect(r.lines.at(-1)).toMatch(/^failed leak and fail: exit 1: /);
    expect(shown(r)).not.toContain(TOKEN.slice(0, 20));
  });

  it('no part of it shows when Netlify echoes it past the 120th character of a refusal', async () => {
    write('vesta/dist/assets/index-abc.js', 'x\n');
    const s = await serve((h, res) => res.writeHead(401).end(`{"code":401,"message":"Access Denied: ${'y'.repeat(40)} bad token ${String(h.headers.authorization)}"}`));
    setRecipe(recipe({ name: 'upload', type: 'netlify', folder: 'vesta/dist', site: 'site-1', check: 'assets/index-*.js' }));
    const r = await deploy(tools(fakeExec(pi5(base), []), { netlifyApi: `${s.url}/api/v1` }), base);
    expect(r.lines.at(-1)).toMatch(/^failed upload: Netlify answered 401: /);
    expect(r.lines.join('\n')).not.toContain(TOKEN.slice(0, 10));
  });
});

/** A merged job's deploy, as the runner calls it: runDeploy with each step's progress and, for restart-self, the hold. */
async function afterMerge(t: DeployTools, sha: string, restartSelf?: DeployRun['restartSelf']) {
  const steps: [number, string, string | null][] = [];
  const outcome = await runDeploy(t, {
    repoName: 'neuro',
    repoPath: repo,
    config: loadRepoConfig(dataDir, repo),
    sha,
    dryRun: false,
    say: () => {},
    onStep: (index, state, detail) => steps.push([index, state, detail]),
    ...(restartSelf ? { restartSelf } : {}),
  });
  return { outcome, steps };
}

describe("a merged job's deploy (runDeploy with its step progress)", () => {
  it('reports each step running, then ok, skipped with why, or failed with its output; nothing after a failure runs', async () => {
    const sha = landed(['frontend/x.js']);
    setRecipe(
      recipe(
        { name: 'one', type: 'run', command: 'echo one' },
        { name: 'vesta only', type: 'run', command: 'echo vesta', when: ['vesta/'] },
        { name: 'build', type: 'run', command: 'npm run build' },
        { name: 'never', type: 'run', command: 'echo never' },
      ),
    );
    const calls: Call[] = [];
    const remote = (command: string): ExecResult =>
      command === 'npm run build' ? { code: 3, stdout: 'building\n', stderr: 'boom: the build broke\n' } : pi5(sha)(command);
    const { outcome, steps } = await afterMerge(tools(fakeExec(remote, calls)), sha);
    expect(outcome.ok).toBe(false);
    expect(outcome.restart).toBe(false);
    expect(outcome.error).toBe('failed build: exit 3: boom: the build broke');
    expect(outcome.log.startsWith(deploysDir(dataDir))).toBe(true);
    expect(steps.map(([i, state]) => `${i} ${state}`)).toEqual(['0 running', '0 ok', '1 skipped', '2 running', '2 failed']);
    expect(steps[2]?.[2]).toBe('nothing under vesta/ changed');
    const failed = steps[4]?.[2] ?? '';
    expect(failed).toContain('exit 3: boom: the build broke');
    expect(failed).toContain('building');
    expect(calls.some((c) => c.command === 'echo never')).toBe(false);
    expect(readFileSync(outcome.log, 'utf8')).toContain('boom: the build broke');
  });

  it('restart-self waits through the hold, logging the steps it waits on, then asks the caller to restart', async () => {
    const sha = landed(['backend/routes/x.js']);
    setRecipe({
      deployedSha: { command: 'git rev-parse HEAD' },
      steps: [
        { name: 'fast-forward', type: 'ff-trunk' },
        { name: 'restart', type: 'restart-self' },
      ],
    });
    const remote = (command: string): ExecResult => (command === 'git rev-parse HEAD' ? ok(`${base}\n`) : ok(''));
    const counts: number[] = [];
    const { outcome, steps } = await afterMerge(tools(fakeExec(remote, [])), sha, async (waiting) => {
      for (const n of [2, 2, 1]) {
        counts.push(n);
        waiting(n);
      }
    });
    expect(outcome).toMatchObject({ ok: true, restart: true, error: null });
    expect(counts).toEqual([2, 2, 1]);
    expect(steps.map(([i, state]) => `${i} ${state}`)).toEqual(['0 running', '0 ok', '1 running', '1 ok']);
    expect(git('rev-parse', 'live')).toBe(sha);
    const log = readFileSync(outcome.log, 'utf8');
    expect(log).toContain('waiting for 2 running steps to finish before restarting');
    expect(log).toContain('waiting for 1 running step to finish before restarting');
    expect(log.match(/waiting for 2/g)).toHaveLength(1);
    expect(log).toContain(`restarting ARIADNE with ${sha.slice(0, 7)}`);
  });

  it("restart-self fails with why when it can't restart (the hold throws, or ctl deploy has no hold), and asks for no restart", async () => {
    const sha = landed(['backend/routes/x.js']);
    setRecipe({ deployedSha: { command: 'git rev-parse HEAD' }, steps: [{ name: 'restart', type: 'restart-self' }] });
    const remote = (command: string): ExecResult => (command === 'git rev-parse HEAD' ? ok(`${base}\n`) : ok(''));
    const thrown = await afterMerge(tools(fakeExec(remote, [])), sha, async () => {
      throw new Error('the app is stopping');
    });
    expect(thrown.outcome).toMatchObject({ ok: false, restart: false, error: 'failed restart: the app is stopping' });
    const byCtl = await deploy(tools(fakeExec(remote, [])), sha);
    expect(byCtl.lines).toContain(`failed restart: ${RESTART_ONLY_IN_APP}`);
    const dry = await deploy(tools(fakeExec(remote, [])), sha, true);
    expect(dry.lines.some((l) => l.startsWith('would fail  restart') && l.includes(RESTART_ONLY_IN_APP))).toBe(true);
  });

  it('restart-self ends ok with no restart when the hold says ARIADNE already runs the commit', async () => {
    const sha = landed(['backend/routes/x.js']);
    setRecipe({ deployedSha: { command: 'git rev-parse HEAD' }, steps: [{ name: 'restart', type: 'restart-self' }] });
    const remote = (command: string): ExecResult => (command === 'git rev-parse HEAD' ? ok(`${base}\n`) : ok(''));
    const { outcome, steps } = await afterMerge(tools(fakeExec(remote, [])), sha, async () => 'not-needed');
    expect(outcome).toMatchObject({ ok: true, restart: false, alreadyRunning: true, error: null });
    expect(steps.at(-1)).toEqual([0, 'ok', `ARIADNE already runs ${sha.slice(0, 7)}: no restart needed`]);
    expect(readFileSync(outcome.log, 'utf8')).toContain('no restart needed');
  });

  it('writes each attempt to a log of its own, named to the caller before step 1', async () => {
    const sha = landed(['frontend/x.js']);
    setRecipe(recipe({ name: 'one', type: 'run', command: 'echo one' }));
    const t = tools(fakeExec(pi5(sha), []));
    const named: string[] = [];
    const attempt = () =>
      runDeploy(t, { repoName: 'neuro', repoPath: repo, config: loadRepoConfig(dataDir, repo), sha, dryRun: false, say: () => {}, onLog: (p) => named.push(p) });
    const first = await attempt();
    const firstText = readFileSync(first.log, 'utf8');
    const second = await attempt();
    expect(named).toEqual([first.log, second.log]);
    expect(second.log).not.toBe(first.log);
    expect(readFileSync(first.log, 'utf8')).toBe(firstText);
    expect(readFileSync(second.log, 'utf8')).toContain('ran one');
  });

  it('takes nothing but a sha', async () => {
    setRecipe(recipe({ name: 'one', type: 'run', command: 'echo <sha>' }));
    const calls: Call[] = [];
    const { outcome, steps } = await afterMerge(tools(fakeExec(pi5(base), calls)), 'main & echo');
    expect(outcome).toMatchObject({ ok: false, error: "failed main & echo: it isn't a commit's sha" });
    expect(steps).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe("the window's Open log", () => {
  const withLog = (log: string | null): Job => ({
    ...createJob({ id: 'job-1', request: 'r', kind: 'build', repoPath: repo, baseBranch: 'live' }, 'T0'),
    deploy: { sha: null, repo: 'neuro', restart: false, state: 'failed', steps: [], log, error: null, waitingFor: null },
  });

  it("opens only the log on the job's record, and only under <data>/deploys/", () => {
    mkdirSync(deploysDir(dataDir), { recursive: true });
    const log = join(deploysDir(dataDir), 'neuro-20261212-140500-1a2b3c4.log');
    writeFileSync(log, '');
    expect(deployLogOf(dataDir, withLog(log))).toEqual({ path: log });
    expect(deployLogOf(dataDir, withLog(null))).toEqual({ why: 'this job has no deploy log yet' });
    const outside = join(root, 'x.log');
    writeFileSync(outside, '');
    expect(deployLogOf(dataDir, withLog(outside))).toHaveProperty('why');
    expect(deployLogOf(dataDir, withLog(join(deploysDir(dataDir), '..', 'repos.json')))).toHaveProperty('why');
    expect(deployLogOf(dataDir, withLog(join(deploysDir(dataDir), 'gone.log')))).toHaveProperty('why');
  });
});
