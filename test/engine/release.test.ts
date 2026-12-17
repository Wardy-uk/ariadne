// The release packages NEURO installs (scripts/build-engine.mjs), built fresh into a scratch folder: what they hold,
// that a CommonJS host can load the engine, and a small host with no Electron and no source running a job end to end.

import { execFileSync, spawnSync } from '../helpers/proc.mjs';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Job } from '../../src/core/job.js';
import type { Workspace } from '../../src/store/store.js';

// The build runs esbuild and tsc; the host spawns node for every step. Slow on Windows.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const ROOT = resolve('.');
let scratch: string;
let built: string;

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'ariadne-release-'));
  built = join(scratch, 'build');
  execFileSync(process.execPath, [join(ROOT, 'scripts', 'build-engine.mjs'), '--out', built], { cwd: ROOT, stdio: 'pipe' });
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const engineDir = (): string => join(built, 'ariadne-engine');
const screensDir = (): string => join(built, 'ariadne-screens');
const json = (file: string): Record<string, unknown> => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;

/** Every module a built file imports or requires, by its specifier. */
function importsIn(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  const found = new Set<string>();
  for (const m of text.matchAll(/\bfrom\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\brequire\(\s*["']([^"']+)["']\s*\)|^\s*import\s+["']([^"']+)["']/gm)) {
    found.add((m[1] ?? m[2] ?? m[3] ?? m[4]) as string);
  }
  return [...found];
}

describe('the engine package', () => {
  it('holds the bundled engine with its types, and the method, hook and safe-remove beside it', () => {
    for (const file of [
      'dist/engine.mjs',
      'dist/engine.cjs',
      'types/engine/index.d.ts',
      'types/runner/ports.d.ts',
      'method/.claude-plugin/plugin.json',
      'method/skills/build/SKILL.md',
      'hook/permission-request.mjs',
      'scripts/safe-remove/safe-remove.cjs',
      'scripts/safe-remove/link-safe.cjs',
    ]) {
      expect(existsSync(join(engineDir(), file)), file).toBe(true);
    }
    expect(readFileSync(join(engineDir(), 'hook', 'permission-request.mjs'), 'utf8')).toBe(readFileSync(join(ROOT, 'hook', 'permission-request.mjs'), 'utf8'));
    expect(readdirSync(join(engineDir(), 'method', 'skills')).sort()).toEqual(readdirSync(join(ROOT, 'method', 'skills')).sort());
  });

  it('names no electron and no dependency at all, and its bundles import only node: built-ins', () => {
    const pkg = json(join(engineDir(), 'package.json'));
    expect(pkg.name).toBe('ariadne-engine');
    expect(pkg.version).toBe(json(join(ROOT, 'package.json')).version);
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'bundleDependencies']) expect(pkg[field], field).toBeUndefined();
    expect(JSON.stringify(pkg)).not.toMatch(/electron/i);
    for (const file of ['engine.mjs', 'engine.cjs']) {
      const imports = importsIn(join(engineDir(), 'dist', file));
      expect(imports.length, file).toBeGreaterThan(0);
      expect(imports.filter((i) => !i.startsWith('node:')), file).toEqual([]);
    }
  });

  it('loads from a CommonJS require() (NEURO backend) and gives its engine factory', () => {
    const host = join(scratch, 'require-check.cjs');
    writeFileSync(
      host,
      [
        "'use strict';",
        'const engine = require(process.argv[2]);',
        'console.log(JSON.stringify({ createEngine: typeof engine.createEngine, Runner: typeof engine.Runner, root: engine.engineAssets().root }));',
      ].join('\n'),
    );
    const r = spawnSync(process.execPath, [host, engineDir()], { encoding: 'utf8' });
    expect(r.stderr).not.toMatch(/Error/);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout.trim().split('\n').pop() ?? '{}')).toEqual({ createEngine: 'function', Runner: 'function', root: engineDir() });
  });
});

describe('the screens package', () => {
  it('exports the job card, Waiting on you and the job screen, importing only React, with the stylesheet', () => {
    const file = join(screensDir(), 'dist', 'screens.mjs');
    const text = readFileSync(file, 'utf8');
    expect(importsIn(file).filter((i) => !['react', 'react-dom', 'react/jsx-runtime'].includes(i))).toEqual([]);
    const exported = /export\s*\{([^}]*)\}\s*;?\s*$/.exec(text.trim())?.[1] ?? '';
    const names = exported.split(',').map((e) => e.trim().split(/\s+as\s+/).pop());
    for (const name of ['JobCard', 'WaitingOnYou', 'JobScreen', 'WaitPanel', 'ApiProvider', 'boardOf']) expect(names, name).toContain(name);
    expect(text).not.toContain('window.workLoop');
    expect(readFileSync(join(screensDir(), 'styles.css'), 'utf8')).toBe(readFileSync(join(ROOT, 'src', 'app', 'renderer', 'styles.css'), 'utf8'));
    expect(existsSync(join(screensDir(), 'types', 'app', 'screens.d.ts'))).toBe(true);
  });

  it('leaves react and react-dom to the host, allowing React 18', () => {
    const pkg = json(join(screensDir(), 'package.json'));
    expect(pkg.peerDependencies).toEqual({ react: '>=18', 'react-dom': '>=18' });
    expect(pkg.dependencies).toBeUndefined();
    expect((pkg.exports as Record<string, unknown>)['./styles.css']).toBe('./styles.css');
  });
});

describe('a small host with no Electron', () => {
  let place: string;
  let data: string;
  let repo: string;
  let state: string;
  let out: {
    job: Job;
    workspace: Workspace;
    assets: { root: string; methodDir: string; hookScript: string; safeRemove: string };
    notes: string[];
    waits: { kind: string; text?: string; summary?: string }[];
    approverAsked: string[];
    refused: string[];
  };

  beforeAll(() => {
    // The package alone, copied where no node_modules and no ARIADNE source can be found.
    place = join(scratch, 'host');
    mkdirSync(place);
    cpSync(engineDir(), join(place, 'ariadne-engine'), { recursive: true });
    cpSync(join(ROOT, 'test', 'engine', 'test-host.cjs'), join(place, 'host.cjs'));
    data = join(scratch, 'data');
    state = join(scratch, 'fake');
    mkdirSync(state);
    repo = join(scratch, 'repo');
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    writeFileSync(join(repo, 'README.md'), 'scratch\n');
    git('add', '.');
    git('commit', '-q', '-m', 'start');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(scratch, 'origin.git')]);
    git('remote', 'add', 'origin', join(scratch, 'origin.git'));
    git('push', '-q', 'origin', 'main');

    const script = {
      understand: [{ ask: 'Which file should greet?' }, { write: { '.work-loop/brief.md': 'Visible change: no', '.work-loop/done-when.md': 'greet.txt says hello.\n' } }],
      build: [{ permission: { tool: 'Bash', input: { command: 'npm test' } }, write: { 'greet.txt': 'hello' } }],
      review: [{ write: { '.work-loop/findings.md': 'Open findings: 0\n' } }],
    };
    const r = spawnSync(
      process.execPath,
      [join(place, 'host.cjs'), join(place, 'ariadne-engine'), data, repo, join(ROOT, 'test', 'runner', 'fake-claude.mjs'), state, JSON.stringify(script)],
      { cwd: place, encoding: 'utf8', timeout: 110_000 },
    );
    if (r.status !== 0) throw new Error(`the host failed (${r.status}): ${r.stderr}`);
    out = JSON.parse(r.stdout.trim().split('\n').pop() ?? '{}') as typeof out;
  });

  const runs = (): { step: string; prompt?: string; pluginDir?: string; settings?: string; decision?: unknown }[] =>
    readFileSync(join(state, 'runs.log'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { step: string });

  it('takes the question in its handler, answers it through the engine, and the job carries on to its end', () => {
    expect(out.waits).toContainEqual({ kind: 'question', text: 'Which file should greet?' });
    const understand = runs().filter((r) => r.step === 'understand' && r.decision === undefined);
    expect(understand).toHaveLength(2);
    expect(understand[1]?.prompt).toContain("Nick's answer:\ngreet.txt");
    expect(out.job).toMatchObject({ stage: 'done', closed: null, prUrl: 'https://github.com/example/scratch/pull/1' });
    expect(out.refused).toEqual([]);
  });

  it('asks its approver first, and answers the card through the engine', () => {
    expect(out.approverAsked).toEqual(['Bash: npm test']);
    expect(out.waits).toContainEqual({ kind: 'approval', summary: 'Bash: npm test' });
    expect(runs().find((r) => r.decision !== undefined)?.decision).toEqual({ behavior: 'allow' });
  });

  it('calls its notify port', () => {
    expect(out.notes.length).toBeGreaterThan(0);
  });

  it("keeps the worktree, the settings files and the SQLite file under the host's data folder, and writes no repos.json", () => {
    expect(resolve(out.workspace.worktree).startsWith(resolve(data))).toBe(true);
    expect(existsSync(join(data, 'jobs.sqlite'))).toBe(true);
    const settings = runs().flatMap((r) => (r.settings ? [r.settings] : []));
    expect(settings.length).toBeGreaterThan(0);
    for (const file of settings) expect(resolve(file).startsWith(resolve(data, 'settings')), file).toBe(true);
    expect(existsSync(join(data, 'repos.json'))).toBe(false);
  });

  it("runs the package's own method, hook and safe-remove", () => {
    const pkg = join(place, 'ariadne-engine');
    expect(out.assets).toEqual({
      root: pkg,
      methodDir: join(pkg, 'method'),
      hookScript: join(pkg, 'hook', 'permission-request.mjs'),
      safeRemove: join(pkg, 'scripts', 'safe-remove', 'safe-remove.cjs'),
    });
    for (const r of runs().filter((l) => l.decision === undefined)) expect(r.pluginDir).toBe(join(pkg, 'method'));
    const hook = (JSON.parse(readFileSync(runs()[0]?.settings ?? '', 'utf8')) as { hooks: { PermissionRequest: { hooks: { command: string }[] }[] } }).hooks
      .PermissionRequest[0]?.hooks[0]?.command;
    expect(hook).toContain(join(pkg, 'hook', 'permission-request.mjs').replace(/\\/g, '/'));
    // The reviewer's copy is thrown away once its findings are back: that removal went through the package's safe-remove.
    expect(out.notes).toContain(`removed ${out.workspace.worktree}-review`);
    expect(existsSync(`${out.workspace.worktree}-review`)).toBe(false);
  });
});
