// npm run setup (scripts/setup-lib.mjs): the tool checks in words, the install-script approval, Electron's files, the
// launch the shortcut and npm run update share, and the stages' order, all with fakes. The real setup isn't run
// here: it would write a shortcut into the user's Start menu.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { APP_ID, PREVIOUS_APP_ID } from '../../src/app/about.js';
import { MCP_SERVER_NAME } from '../../src/core/reach.js';
import {
  MCP_NAME,
  type SetupTools,
  SHORTCUT_SCRIPT,
  checkGit,
  checkNode,
  electronFilesProblem,
  launchOf,
  mcpAddArgs,
  mcpAddLine,
  parseGitVersion,
  requiredNode,
  runSetup,
  shortcutEnv,
  shortcutPath,
} from '../../scripts/setup-lib.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts: string[]): string => readFileSync(join(ROOT, ...parts), 'utf8');
const pkg = JSON.parse(read('package.json')) as {
  engines: { node: string };
  scripts: Record<string, string>;
  allowScripts: Record<string, boolean>;
};
const lock = JSON.parse(read('package-lock.json')) as { packages: Record<string, { version: string }> };
const NEEDED = requiredNode(pkg.engines.node);

describe('the tool check', () => {
  it("reads the Node version from package.json's engines.node", () => {
    expect(pkg.engines.node).toBe('>=24');
    expect(NEEDED).toEqual({ parts: [24, 0, 0], text: '24' });
    expect(requiredNode('>=24.1.2')).toEqual({ parts: [24, 1, 2], text: '24.1.2' });
    expect(() => requiredNode('^24')).toThrow(/engines\.node/);
  });

  it("says in words that Node isn't installed, and which version is needed", () => {
    const said = checkNode(null, NEEDED);
    expect(said).toMatch(/Node\.js isn't installed/);
    expect(said).toMatch(/ARIADNE needs Node 24 or later/);
    expect(said).toMatch(/nodejs\.org/);
  });

  it('says Node 22 is too old and 24 or later is needed; 24 and later are fine', () => {
    expect(checkNode('v22.11.0', NEEDED)).toBe(
      'Node 22.11.0 is too old: ARIADNE needs Node 24 or later. Install it from https://nodejs.org, then run npm run setup again.',
    );
    expect(checkNode('v24.0.0', NEEDED)).toBeNull();
    expect(checkNode('v24.22.1', NEEDED)).toBeNull();
    expect(checkNode('v26.1.0', NEEDED)).toBeNull();
    expect(checkNode('v24.0.0', requiredNode('>=24.1'))).toMatch(/24\.0\.0 is too old/);
  });

  it("says git isn't installed, or is too old below 2.38; 2.38 and later are fine", () => {
    expect(checkGit(null)).toMatch(/git isn't installed/);
    expect(checkGit(null)).toMatch(/2\.38 or later/);
    expect(checkGit('2.37.0')).toMatch(/^git 2\.37\.0 is too old: ARIADNE needs git 2\.38 or later\./);
    expect(checkGit('2.37.5.windows.1')).toMatch(/too old/);
    expect(checkGit('2.38.0')).toBeNull();
    expect(checkGit('2.47.1.windows.2')).toBeNull();
    expect(checkGit('3.0.0')).toBeNull();
  });

  it("reads git's version from git --version", () => {
    expect(parseGitVersion('git version 2.47.1.windows.2\n')).toBe('2.47.1.windows.2');
    expect(parseGitVersion('git version 2.37.0')).toBe('2.37.0');
    expect(parseGitVersion('')).toBeNull();
  });

  it('keeps to syntax an old Node can parse, so a too-old Node gets the sentence', () => {
    for (const file of ['setup.mjs', 'setup-lib.mjs']) {
      const code = read('scripts', file).replace(/^\s*\/\/.*$/gm, '');
      expect(code, file).not.toMatch(/\?\?|\?\.[\w([]/);
      expect(code, file).not.toMatch(/^await /m);
    }
  });
});

describe('install scripts', () => {
  it("approves exactly electron's and esbuild's, pinned to the lockfile's versions", () => {
    const electron = lock.packages['node_modules/electron']?.version;
    const esbuild = lock.packages['node_modules/esbuild']?.version;
    expect(electron).toBeTruthy();
    expect(esbuild).toBeTruthy();
    expect(pkg.allowScripts).toEqual({ [`electron@${electron}`]: true, [`esbuild@${esbuild}`]: true });
  });

  it('never turns the policy off or widens it', () => {
    if (existsSync(join(ROOT, '.npmrc'))) expect(read('.npmrc')).not.toMatch(/scripts/i);
    for (const file of ['setup.mjs', 'setup-lib.mjs', 'update.mjs', 'update-lib.mjs']) {
      const code = read('scripts', file).replace(/^\s*\/\/.*$/gm, '');
      expect(code, file).not.toMatch(/allow-scripts|ignore-scripts|allowScripts/i);
    }
  });

  it('runs plain npm ci', async () => {
    const t = fakeTools();
    expect(await runSetup(t.tools)).toBe(0);
    expect(t.calls[0]).toEqual('npm ci');
  });
});

describe('npm run setup and npm run update', () => {
  it('run scripts/setup.mjs and scripts/update.mjs', () => {
    expect(pkg.scripts['setup']).toBe('node scripts/setup.mjs');
    expect(pkg.scripts['update']).toBe('node scripts/update.mjs');
  });
});

describe("Electron's files", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'electron-files-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '45.7.0' }));
    mkdirSync(join(dir, 'dist'));
    writeFileSync(join(dir, 'path.txt'), 'electron.exe');
    writeFileSync(join(dir, 'dist', 'version'), 'v45.7.0');
    writeFileSync(join(dir, 'dist', 'electron.exe'), '');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const fs = { existsSync, readFileSync };

  it('pass with path.txt, a matching dist/version and the executable', () => {
    expect(electronFilesProblem(dir, fs)).toBeNull();
  });

  it('name path.txt when it is missing', () => {
    rmSync(join(dir, 'path.txt'));
    expect(electronFilesProblem(dir, fs)).toBe(`${join(dir, 'path.txt')} is missing`);
  });

  it('name dist/version when it is missing or another version', () => {
    writeFileSync(join(dir, 'dist', 'version'), '44.0.0');
    expect(electronFilesProblem(dir, fs)).toBe(`${join(dir, 'dist', 'version')} says 44.0.0, not Electron 45.7.0`);
    rmSync(join(dir, 'dist', 'version'));
    expect(electronFilesProblem(dir, fs)).toBe(`${join(dir, 'dist', 'version')} is missing`);
  });

  it('name the executable when it is missing', () => {
    rmSync(join(dir, 'dist', 'electron.exe'));
    expect(electronFilesProblem(dir, fs)).toBe(`${join(dir, 'dist', 'electron.exe')} is missing`);
  });
});

/** Fake tools: an Electron whose files are there, or missing until install.js runs, or never there. */
function fakeTools(over: Partial<SetupTools> & { electron?: 'there' | 'after-install' | 'never' } = {}) {
  const calls: string[] = [];
  const said: string[] = [];
  let installed = over.electron !== 'after-install' && over.electron !== 'never';
  const files = (): Record<string, string> =>
    installed
      ? { 'E/package.json': '{"version":"45.7.0"}', 'E/path.txt': 'electron.exe', 'E/dist/version': '45.7.0', 'E/dist/electron.exe': '' }
      : { 'E/package.json': '{"version":"45.7.0"}' };
  const norm = (p: string): string => p.split('\\').join('/');
  const tools: SetupTools = {
    say: (line) => said.push(line),
    nodeVersion: 'v24.22.1',
    gitVersion: '2.53.0.windows.1',
    engines: '>=24',
    npm: async (args) => {
      calls.push(`npm ${args.join(' ')}`);
      return 0;
    },
    node: async (args) => {
      calls.push(`node ${args.map(norm).join(' ')}`);
      if (over.electron === 'after-install') installed = true;
      return 0;
    },
    electronDir: 'E',
    fs: {
      existsSync: (p) => norm(p) in files(),
      readFileSync: (p) => {
        const text = files()[norm(p)];
        if (text === undefined) throw new Error(`ENOENT ${p}`);
        return text;
      },
    },
    platform: 'win32',
    makeShortcut: async () => {
      calls.push('shortcut');
      return null;
    },
    ...over,
  };
  return { tools, calls, said };
}

describe('runSetup', () => {
  it('runs npm ci, checks Electron, builds and makes the shortcut, in that order', async () => {
    const t = fakeTools();
    expect(await runSetup(t.tools)).toBe(0);
    expect(t.calls).toEqual(['npm ci', 'npm run app:build', 'shortcut']);
    expect(t.said.at(-1)).toBe('ARIADNE is set up. Start it from the Start menu or the desktop: ARIADNE.');
  });

  it('stops before npm ci when Node is missing or too old, or git is', async () => {
    for (const over of [{ nodeVersion: null }, { nodeVersion: 'v22.11.0' }, { gitVersion: null }, { gitVersion: '2.37.0' }]) {
      const t = fakeTools(over);
      expect(await runSetup(t.tools)).not.toBe(0);
      expect(t.calls).toEqual([]);
    }
    const both = fakeTools({ nodeVersion: 'v22.11.0', gitVersion: null });
    await runSetup(both.tools);
    expect(both.said.join('\n')).toMatch(/Node 22\.11\.0 is too old[\s\S]*git isn't installed/);
  });

  it("runs Electron's install.js when its files are missing, then checks again", async () => {
    const t = fakeTools({ electron: 'after-install' });
    expect(await runSetup(t.tools)).toBe(0);
    expect(t.calls).toEqual(['npm ci', 'node E/install.js', 'npm run app:build', 'shortcut']);
  });

  it("fails in words, naming what's missing, when the download didn't bring them", async () => {
    const t = fakeTools({ electron: 'never' });
    expect(await runSetup(t.tools)).toBe(1);
    expect(t.calls).toEqual(['npm ci', 'node E/install.js']);
    expect(t.said.at(-1)).toMatch(/^Electron's files are still missing: E[/\\]path\.txt is missing\. .*network or a proxy/);
  });

  it('stops when npm ci or the build fails, or the shortcut', async () => {
    const ci = fakeTools({ npm: async () => 1 });
    expect(await runSetup(ci.tools)).toBe(1);
    expect(ci.said.at(-1)).toMatch(/npm ci failed/);
    const shortcut = fakeTools({ makeShortcut: async () => 'access denied' });
    expect(await runSetup(shortcut.tools)).toBe(1);
    expect(shortcut.said.at(-1)).toMatch(/Couldn't make the shortcuts: access denied/);
  });

  it('makes no shortcut off Windows, saying so', async () => {
    const t = fakeTools({ platform: 'linux' });
    expect(await runSetup(t.tools)).toBe(0);
    expect(t.calls).toEqual(['npm ci', 'npm run app:build']);
    expect(t.said.join('\n')).toMatch(/no Start menu shortcut/);
  });
});

describe('the MCP server offer', () => {
  const CHECKOUT = 'C:\\Users\\someone\\ariadne';
  const NODE = 'C:\\Program Files\\nodejs\\node.exe';

  it('prints the claude mcp add line: stdio, user scope, the checkout\'s built server run by this Node', () => {
    expect(mcpAddArgs(CHECKOUT, NODE, 'win32')).toEqual(['mcp', 'add', '--transport', 'stdio', '--scope', 'user', MCP_NAME, '--', NODE, 'C:\\Users\\someone\\ariadne\\dist\\app\\mcp.mjs']);
    expect(MCP_NAME).toBe(MCP_SERVER_NAME);
    expect(mcpAddLine(CHECKOUT, NODE, 'win32')).toBe(
      'claude mcp add --transport stdio --scope user ariadne -- "C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\someone\\ariadne\\dist\\app\\mcp.mjs"',
    );
    expect(pkg.scripts['app:build']).toBeTruthy();
    expect(read('scripts', 'build-app.mjs')).toContain("'src/mcp-main.ts'");
  });

  it('with no terminal to ask at, only prints the line and runs nothing', async () => {
    const t = fakeTools({ checkout: CHECKOUT, nodePath: NODE });
    expect(await runSetup(t.tools)).toBe(0);
    expect(t.said.join('\n')).toContain(mcpAddLine(CHECKOUT, NODE, 'win32'));
    expect(t.calls).toEqual(['npm ci', 'npm run app:build', 'shortcut']);
    expect(t.said.at(-1)).toMatch(/^ARIADNE is set up/);
  });

  it('runs claude mcp add only after a yes', async () => {
    const ran: string[][] = [];
    const asked: string[] = [];
    const yes = fakeTools({ checkout: CHECKOUT, nodePath: NODE, ask: async (q) => (asked.push(q), true), claude: async (args) => (ran.push(args), 0) });
    expect(await runSetup(yes.tools)).toBe(0);
    expect(asked).toEqual(['Add it to Claude Code now? [y/N] ']);
    expect(ran).toEqual([mcpAddArgs(CHECKOUT, NODE, 'win32')]);
    expect(yes.said.join('\n')).toMatch(/Added: start a new Claude Code session/);

    const no = fakeTools({ checkout: CHECKOUT, nodePath: NODE, ask: async () => false, claude: async (args) => (ran.push(args), 0) });
    ran.length = 0;
    expect(await runSetup(no.tools)).toBe(0);
    expect(ran).toEqual([]);
    expect(no.said.join('\n')).toMatch(/Not added/);
  });

  it('never fails setup: a failed add, or no claude at all, only says so', async () => {
    const failed = fakeTools({ checkout: CHECKOUT, ask: async () => true, claude: async () => 1 });
    expect(await runSetup(failed.tools)).toBe(0);
    expect(failed.said.join('\n')).toMatch(/claude mcp add failed \(exit code 1\)/);
    const missing = fakeTools({ checkout: CHECKOUT, ask: async () => true, claude: async () => { throw new Error('spawn claude ENOENT'); } });
    expect(await runSetup(missing.tools)).toBe(0);
    expect(missing.said.join('\n')).toMatch(/Couldn't run claude/);
  });

  it('writes nothing to .claude/settings.json', () => {
    for (const file of ['setup.mjs', 'setup-lib.mjs']) {
      const code = read('scripts', file).replace(/^\s*(\/\/|\/\*\*?|\*).*$/gm, '');
      expect(code, file).not.toMatch(/settings\.json/);
    }
  });
});

describe('the launch and the shortcut', () => {
  it("is Electron's executable with the checkout as its one argument and its working folder", () => {
    expect(launchOf('C:\\x\\ariadne', 'win32')).toEqual({
      file: 'C:\\x\\ariadne\\node_modules\\electron\\dist\\electron.exe',
      args: ['C:\\x\\ariadne'],
      cwd: 'C:\\x\\ariadne',
    });
  });

  it("is ARIADNE.lnk in the user's Start menu Programs folder", () => {
    expect(shortcutPath('C:\\Users\\someone\\AppData\\Roaming')).toBe(
      'C:\\Users\\someone\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\ARIADNE.lnk',
    );
  });

  it('is made from the launch, with the paths only in the environment', () => {
    expect(shortcutEnv('C:\\x\\ariadne', 'C:\\A')).toEqual({
      ARIADNE_LNK: 'C:\\A\\Microsoft\\Windows\\Start Menu\\Programs\\ARIADNE.lnk',
      ARIADNE_TARGET: 'C:\\x\\ariadne\\node_modules\\electron\\dist\\electron.exe',
      ARIADNE_ARGS: '"C:\\x\\ariadne"',
      ARIADNE_CWD: 'C:\\x\\ariadne',
      ARIADNE_ICON: 'C:\\x\\ariadne\\build\\icon.ico',
      ARIADNE_APP_ID: APP_ID,
    });
    expect(SHORTCUT_SCRIPT).not.toMatch(/[A-Z]:\\/);
    for (const name of ['ARIADNE_LNK', 'ARIADNE_TARGET', 'ARIADNE_ARGS', 'ARIADNE_CWD', 'ARIADNE_ICON', 'ARIADNE_APP_ID']) expect(SHORTCUT_SCRIPT).toContain(`$env:${name}`);
  });

  it("stamps the app id on each saved shortcut, and fails rather than leave one unstamped", () => {
    // After the one Save, from the environment, never written into the script; the script stops on any error.
    expect(SHORTCUT_SCRIPT).toContain('$ErrorActionPreference = "Stop"');
    expect(SHORTCUT_SCRIPT).toMatch(/\$s\.Save\(\); \[AriadneLnk\]::Stamp\(\$place, \$env:ARIADNE_APP_ID\)/);
    expect(SHORTCUT_SCRIPT).toContain('System.Runtime.InteropServices');
    expect(SHORTCUT_SCRIPT).toContain('9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3');
    expect(SHORTCUT_SCRIPT).toContain('Marshal.ThrowExceptionForHR(store.SetValue(');
    expect(SHORTCUT_SCRIPT).toContain('throw "ARIADNE_APP_ID is not set"');
    expect(SHORTCUT_SCRIPT).not.toContain(APP_ID);
    expect(SHORTCUT_SCRIPT).not.toContain(PREVIOUS_APP_ID);
  });

  it("carries ARIADNE's own icon, the .ico npm run icons makes, not electron.exe's atom", () => {
    expect(SHORTCUT_SCRIPT).toContain('$s.IconLocation = $env:ARIADNE_ICON;');
    expect(read('scripts', 'setup.mjs')).toContain('shortcutEnv(checkout, appData)');
    expect(read('scripts', 'update.mjs')).toContain('launchOf(checkout)');
  });

  it("is saved in the Start menu and on Windows' own Desktop folder, the same shortcut in both", () => {
    // GetFolderPath, not %USERPROFILE%\Desktop: OneDrive can move the desktop.
    expect(SHORTCUT_SCRIPT).toContain("Join-Path ([Environment]::GetFolderPath('Desktop')) 'ARIADNE.lnk'");
    expect(SHORTCUT_SCRIPT).toMatch(/\$places = @\(\$env:ARIADNE_LNK, \(Join-Path/);
    expect(SHORTCUT_SCRIPT).toMatch(/foreach \(\$place in \$places\) \{ \$s = \$shell\.CreateShortcut\(\$place\);/);
    expect(SHORTCUT_SCRIPT.match(/\.Save\(\)/g)).toHaveLength(1);
    expect(SHORTCUT_SCRIPT).not.toMatch(/USERPROFILE|[A-Z]:\\/i);
  });
});
