// The test helper that starts every process a test starts: each call reaches node's own function with
// `windowsHide: true`, whatever form it was called in and whatever the caller passed.

import { beforeEach, describe, expect, it, vi } from 'vitest';

// The spies wrap node's real functions and are handed out by the mock, so this file never imports the module itself.
type Fn = (...args: unknown[]) => unknown;
const real = vi.hoisted(() => ({}) as Record<'spawn' | 'spawnSync' | 'execFile' | 'execFileSync', ReturnType<typeof vi.fn>>);

vi.mock('node:child_process', async (original) => {
  const actual = await original<Record<string, Fn>>();
  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync'] as const) real[name] = vi.fn(actual[name]!);
  return { ...actual, ...real };
});

const { spawn, spawnSync, execFile, execFileSync } = await import('./proc.mjs');

const NODE = process.execPath;

describe('test/helpers/proc.mjs (check 1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('spawnSync runs the process and passes windowsHide: true', () => {
    const r = spawnSync(NODE, ['-e', '0']);
    expect(r.status).toBe(0);
    expect(real.spawnSync).toHaveBeenCalledWith(NODE, ['-e', '0'], { windowsHide: true });
  });

  it('execFileSync runs the process and passes windowsHide: true', () => {
    expect(execFileSync(NODE, ['-p', '1 + 1'], { encoding: 'utf8' }).trim()).toBe('2');
    expect(real.execFileSync).toHaveBeenCalledWith(NODE, ['-p', '1 + 1'], { encoding: 'utf8', windowsHide: true });
  });

  it('spawn runs the process and passes windowsHide: true', async () => {
    const child = spawn(NODE, ['-e', 'process.exit(3)'], { stdio: 'ignore' });
    const code = await new Promise((resolve) => child.on('exit', resolve));
    expect(code).toBe(3);
    expect(real.spawn).toHaveBeenCalledWith(NODE, ['-e', 'process.exit(3)'], { stdio: 'ignore', windowsHide: true });
  });

  it('execFile passes windowsHide: true and keeps its callback last', async () => {
    const out = await new Promise<string>((resolve, reject) => {
      execFile(NODE, ['-p', '"hi"'], { encoding: 'utf8' }, (err, stdout) => (err ? reject(err) : resolve(String(stdout).trim())));
    });
    expect(out).toBe('hi');
    expect(real.execFile).toHaveBeenCalledWith(NODE, ['-p', '"hi"'], { encoding: 'utf8', windowsHide: true }, expect.any(Function));
  });

  it('takes every form: (file), (file, args), (file, options), (file, args, options)', () => {
    spawnSync(NODE);
    spawnSync(NODE, ['-e', '0']);
    spawnSync(NODE, { input: '' });
    spawnSync(NODE, ['-e', '0'], { cwd: process.cwd() });
    expect(vi.mocked(real.spawnSync).mock.calls).toEqual([
      [NODE, { windowsHide: true }],
      [NODE, ['-e', '0'], { windowsHide: true }],
      [NODE, { input: '', windowsHide: true }],
      [NODE, ['-e', '0'], { cwd: process.cwd(), windowsHide: true }],
    ]);
  });

  it('the shell form still works', () => {
    const r = spawnSync('node -e "0"', { shell: true });
    expect(r.status).toBe(0);
    expect(real.spawnSync).toHaveBeenCalledWith('node -e "0"', { shell: true, windowsHide: true });
  });

  it('a caller passing windowsHide: false still gets true', () => {
    spawnSync(NODE, ['-e', '0'], { windowsHide: false });
    expect(real.spawnSync).toHaveBeenCalledWith(NODE, ['-e', '0'], { windowsHide: true });
  });
});
