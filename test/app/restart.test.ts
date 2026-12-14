// How restart-self starts its relauncher (src/app/restart.ts), and why: a detached child stays in its parent's job
// object and dies with it (proved on Windows 14 Dec 2026 with a stand-in app in a kill-on-close job: detached killed,
// Win32_Process.Create survived; with the silent-breakaway flag libuv's own jobs carry, detached survived). The real
// launch is not run here: it needs Windows and a real process tree.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DIRECT_SPAWN_OPTIONS, RELAUNCH_COMMAND_ENV, WMI_LAUNCH_SCRIPT, breakawayLauncher, relauncherCommandLine } from '../../src/app/restart.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const main = readFileSync(join(ROOT, 'src', 'app', 'main.ts'), 'utf8');

const NODE = 'C:\\Program Files\\nodejs\\node.exe';
const SCRIPT = 'C:\\Users\\Pilot\\ariadne\\scripts\\relaunch.mjs';
const CHECKOUT = 'C:\\Users\\Pilot\\my ariadne';
const LOG = 'C:\\Users\\Pilot\\AppData\\Local\\work-loop\\logs\\relaunch.log';

function launcher() {
  const l = breakawayLauncher('win32', { PATH: 'C:\\x', KEEP: 'yes' }, NODE, SCRIPT, 4242, CHECKOUT, LOG);
  expect(l).not.toBeNull();
  return l!;
}

describe('the relauncher is started outside the old app\'s job', () => {
  it('on Windows, through PowerShell calling Win32_Process.Create (the WMI service makes the process, not the app)', () => {
    const l = launcher();
    expect(l.file).toBe('powershell.exe');
    expect(l.args.slice(0, 4)).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass']);
    expect(l.args[4]).toBe('-EncodedCommand');
    const script = Buffer.from(l.args[5] as string, 'base64').toString('utf16le');
    expect(script).toBe(WMI_LAUNCH_SCRIPT);
    expect(script).toContain("([wmiclass]'Win32_Process').Create(");
    // The first window hidden, and failure shown as a non-zero exit so main.ts can fall back.
    expect(script).toContain('$si.ShowWindow = 0');
    expect(script).toMatch(/ReturnValue -ne 0\) \{[^}]*exit 1/);
  });

  it('is hidden, bounded in time, and keeps the app\'s environment alongside the command line', () => {
    const l = launcher();
    expect(l.options.windowsHide).toBe(true);
    expect(l.options.timeout).toBeGreaterThan(0);
    expect(l.options.env.KEEP).toBe('yes');
    expect(l.options.env.PATH).toBe('C:\\x');
  });

  it("carries the relauncher's command line in an environment variable, so no path is ever parsed as script", () => {
    const l = launcher();
    expect(l.options.env[RELAUNCH_COMMAND_ENV]).toBe(`"${NODE}" "${SCRIPT}" 4242 "${CHECKOUT}" "${LOG}"`);
    const script = Buffer.from(l.args[5] as string, 'base64').toString('utf16le');
    for (const path of [NODE, SCRIPT, CHECKOUT, LOG]) expect(script).not.toContain(path);
    expect(script).toContain(`$env:${RELAUNCH_COMMAND_ENV}`);
    expect(l.args.join(' ')).not.toContain(CHECKOUT);
  });

  it('quotes every path whole, so a space in a folder name is one argument', () => {
    expect(relauncherCommandLine('C:\\a b\\node.exe', 'C:\\c d\\relaunch.mjs', 7, 'C:\\e f', 'C:\\g h\\x.log')).toBe(
      '"C:\\a b\\node.exe" "C:\\c d\\relaunch.mjs" 7 "C:\\e f" "C:\\g h\\x.log"',
    );
  });

  it('a checkout ending in a backslash reaches the relauncher as itself, not swallowing the log path (Windows argv rules)', () => {
    // CommandLineToArgvW / the C runtime's rules, which node's own argv follows: 2n backslashes then a quote are n
    // backslashes and the quote toggles; 2n+1 then a quote are n and a literal quote; other backslashes are literal.
    const argvOf = (line: string): string[] => {
      const out: string[] = [];
      let cur = '';
      let inQuotes = false;
      let any = false;
      for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (c === '\\') {
          let n = 0;
          while (line[i] === '\\') { n++; i++; }
          if (line[i] === '"') {
            cur += '\\'.repeat(Math.floor(n / 2));
            if (n % 2 === 1) cur += '"';
            else inQuotes = !inQuotes;
            any = true;
          } else {
            cur += '\\'.repeat(n);
            i--;
          }
          any = true;
        } else if (c === '"') {
          inQuotes = !inQuotes;
          any = true;
        } else if ((c === ' ' || c === '\t') && !inQuotes) {
          if (any) out.push(cur);
          cur = '';
          any = false;
        } else {
          cur += c;
          any = true;
        }
      }
      if (any) out.push(cur);
      return out;
    };
    const checkout = 'C:\\Users\\Pilot\\ariadne\\';
    expect(argvOf(relauncherCommandLine(NODE, SCRIPT, 4242, checkout, LOG))).toEqual([NODE, SCRIPT, '4242', checkout, LOG]);
    const spaced = 'C:\\Users\\Pilot\\my ariadne\\\\';
    expect(argvOf(relauncherCommandLine(NODE, SCRIPT, 4242, spaced, LOG))).toEqual([NODE, SCRIPT, '4242', spaced, LOG]);
  });

  it("refuses a path with a quote or a line break in it: a command line can't carry one", () => {
    expect(() => relauncherCommandLine(NODE, SCRIPT, 1, 'C:\\a"b', LOG)).toThrow(/can't start the relauncher/);
    expect(() => relauncherCommandLine(NODE, SCRIPT, 1, 'C:\\a\nb', LOG)).toThrow(/can't start the relauncher/);
  });

  it('off Windows there is no job to leave: no launcher, the direct start', () => {
    expect(breakawayLauncher('linux', {}, '/usr/bin/node', '/a/relaunch.mjs', 1, '/a', '/a/log')).toBeNull();
    expect(breakawayLauncher('darwin', {}, '/usr/bin/node', '/a/relaunch.mjs', 1, '/a', '/a/log')).toBeNull();
  });

  it("the direct start stays today's: detached, no stdio, hidden", () => {
    expect(DIRECT_SPAWN_OPTIONS).toEqual({ detached: true, stdio: 'ignore', windowsHide: true });
  });
});

describe('restartFrom in main.ts', () => {
  const body = main.slice(main.indexOf('function restartFrom('), main.indexOf('/** Opens a folder in a new VS Code window.'));

  it('starts the relauncher through the launcher first, and quits only once it has started', () => {
    expect(body).toMatch(/breakawayLauncher\(process\.platform, process\.env, nodePath, script, process\.pid, checkout, logFile\)/);
    expect(body).toMatch(/execFile\(launcher\.file, launcher\.args, launcher\.options, /);
    expect(body).toMatch(/if \(!err\) return quit\(\);/);
    // The app quits after the launcher exited 0 (or after the direct spawn event), never before.
    expect(body.indexOf('execFile(')).toBeLessThan(body.indexOf('return quit()'));
  });

  it('falls back to the direct detached start when the launcher fails, and says so in the relaunch log', () => {
    expect(body).toMatch(/starting the relauncher through WMI failed/);
    expect(body).toMatch(/relaunchLog\(/);
    expect(body).toMatch(/spawn\(nodePath, \[script, String\(process\.pid\), checkout, logFile\], DIRECT_SPAWN_OPTIONS\)/);
    expect(body).toMatch(/child\.once\('spawn', \(\) => \{\s*child\.unref\(\);\s*quit\(\);/);
    expect(body).toMatch(/if \(launcher === null\) return direct\(\);/);
  });

  it('nothing else in main.ts spawns the relauncher', () => {
    expect(main.match(/join\(root, 'scripts', 'relaunch\.mjs'\)/g)).toHaveLength(1);
    expect(main.match(/DIRECT_SPAWN_OPTIONS/g)).toHaveLength(2); // the import and the one use
  });
});
