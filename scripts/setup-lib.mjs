// npm run setup's logic, with everything it touches passed in, so tests can run it with fakes.
//
// It runs before npm ci, on whatever Node the machine has, so it has no dependencies and keeps to syntax an old
// Node still parses (no ?., no ??, no top-level await): a Node that is too old gets the sentence saying so, not a
// syntax error. test/scripts/setup.test.ts holds it to that.

import { join, posix, win32 } from 'node:path';
import appId from './app-id.cjs';

// ARIADNE's app id, from the one file that defines it. A static import, not a runtime require: the app bundles this
// file into dist/app/main.mjs, and a require would look for ./app-id.cjs beside the bundle, where nothing is.
const { APP_ID } = appId;

export const NODE_DOWNLOAD = 'https://nodejs.org';
export const GIT_DOWNLOAD = 'https://git-scm.com';
/** git 2.38 brought `git merge-tree --write-tree`, which the app uses to list a PR's conflicting files. */
export const GIT_NEEDED = '2.38';
const AGAIN = 'then run npm run setup again.';

/** The leading numbers of a version, `v22.11.0` or `2.47.1.windows.2`, as [major, minor, patch]; null if none. */
export function versionParts(text) {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(text || '').trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)];
}

/** Whether version a is at least version b, both as [major, minor, patch]. */
function atLeast(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

/** The Node version package.json's `engines.node` asks for (`>=24` or `>=24.1.0`): its parts and how to say it. */
export function requiredNode(engines) {
  const m = /^\s*>=\s*v?(\d+(?:\.\d+){0,2})\s*$/.exec(String(engines || ''));
  if (!m) throw new Error(`package.json's engines.node is "${engines}": setup understands only ">=<version>".`);
  return { parts: versionParts(m[1]), text: m[1] };
}

/** null when the Node found will do; else what's wrong, what's needed and where to get it, in one sentence. */
export function checkNode(found, required) {
  const needs = `ARIADNE needs Node ${required.text} or later.`;
  if (!found) return `Node.js isn't installed (or isn't on PATH): ${needs} Install it from ${NODE_DOWNLOAD}, ${AGAIN}`;
  const parts = versionParts(found);
  const shown = String(found).trim().replace(/^v/, '');
  if (!parts) return `Couldn't read Node's version ("${shown}"): ${needs} Install it from ${NODE_DOWNLOAD}, ${AGAIN}`;
  if (atLeast(parts, required.parts)) return null;
  return `Node ${shown} is too old: ${needs} Install it from ${NODE_DOWNLOAD}, ${AGAIN}`;
}

/** The version in `git --version`'s output (`git version 2.47.1.windows.2` gives `2.47.1.windows.2`), else null. */
export function parseGitVersion(output) {
  const m = /git version\s+(\S+)/.exec(String(output || ''));
  return m ? m[1] : null;
}

/** null when the git found will do; else the sentence. */
export function checkGit(found) {
  const needs = `ARIADNE needs git ${GIT_NEEDED} or later.`;
  if (!found) return `git isn't installed (or isn't on PATH): ${needs} Install it from ${GIT_DOWNLOAD}, ${AGAIN}`;
  const parts = versionParts(found);
  if (!parts) return `Couldn't read git's version ("${found}"): ${needs} Install it from ${GIT_DOWNLOAD}, ${AGAIN}`;
  if (atLeast(parts, versionParts(GIT_NEEDED))) return null;
  return `git ${found} is too old: ${needs} Install a newer one from ${GIT_DOWNLOAD}, ${AGAIN}`;
}

/**
 * null when Electron's own files are there, else what is missing. `dir` is node_modules/electron. The same three
 * things Electron's install.js checks: path.txt names the executable, dist/version is this package's version, and
 * the executable is in dist. `fs` needs existsSync and readFileSync.
 */
export function electronFilesProblem(dir, fs) {
  const pkg = join(dir, 'package.json');
  if (!fs.existsSync(pkg)) return `the electron package isn't installed (no ${pkg})`;
  const version = JSON.parse(fs.readFileSync(pkg, 'utf8')).version;
  const pathTxt = join(dir, 'path.txt');
  if (!fs.existsSync(pathTxt)) return `${pathTxt} is missing`;
  const versionFile = join(dir, 'dist', 'version');
  if (!fs.existsSync(versionFile)) return `${versionFile} is missing`;
  const distVersion = fs.readFileSync(versionFile, 'utf8').trim().replace(/^v/, '');
  if (distVersion !== version) return `${versionFile} says ${distVersion}, not Electron ${version}`;
  const exe = join(dir, 'dist', fs.readFileSync(pathTxt, 'utf8').trim());
  if (!fs.existsSync(exe)) return `${exe} is missing`;
  return null;
}

/**
 * How ARIADNE is started from a checkout without a terminal: Electron's own executable with the checkout as its app,
 * which is what `electron .` runs. The Start menu shortcut and npm run update's restart both use this.
 */
export function launchOf(checkout, platform) {
  const p = platform || process.platform;
  const path = p === 'win32' ? win32 : posix;
  const exe = p === 'win32' ? 'electron.exe' : p === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron';
  return { file: path.join(checkout, 'node_modules', 'electron', 'dist', exe), args: [checkout], cwd: checkout };
}

/** The Start menu shortcut, in the user's own Programs folder (`appData` is %APPDATA%). */
export function shortcutPath(appData) {
  return win32.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'ARIADNE.lnk');
}

/**
 * WScript.Shell has no property store, so a shortcut's System.AppUserModel.ID is set by this small C# helper (through
 * IPropertyStore, from shell32) after the shortcut is saved. It throws on any failing HRESULT. No single quotes and no
 * comments in it: it sits in a single-quoted PowerShell string. The id comes in as an argument, never in this text.
 */
const STAMP_SOURCE = [
  'using System; using System.Runtime.InteropServices;',
  'public static class AriadneLnk {',
  ' [StructLayout(LayoutKind.Sequential, Pack = 4)] struct PROPERTYKEY { public Guid fmtid; public uint pid; }',
  ' [StructLayout(LayoutKind.Explicit, Size = 24)] struct PROPVARIANT { [FieldOffset(0)] public ushort vt; [FieldOffset(8)] public IntPtr p; }',
  ' [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  ' interface IPropertyStore { int GetCount(out uint c); int GetAt(uint i, out PROPERTYKEY k); int GetValue(ref PROPERTYKEY k, out PROPVARIANT v); int SetValue(ref PROPERTYKEY k, ref PROPVARIANT v); int Commit(); }',
  ' [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern int SHGetPropertyStoreFromParsingName(string path, IntPtr bc, int flags, ref Guid iid, out IPropertyStore store);',
  ' [DllImport("ole32.dll")] static extern int PropVariantClear(ref PROPVARIANT pv);',
  ' public static void Stamp(string path, string id) {',
  '  Guid iid = new Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"); IPropertyStore store;',
  '  Marshal.ThrowExceptionForHR(SHGetPropertyStoreFromParsingName(path, IntPtr.Zero, 2, ref iid, out store));',
  '  try {',
  '   PROPERTYKEY key = new PROPERTYKEY(); key.fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"); key.pid = 5;',
  '   PROPVARIANT v = new PROPVARIANT(); v.vt = 31; v.p = Marshal.StringToCoTaskMemUni(id);',
  '   try { Marshal.ThrowExceptionForHR(store.SetValue(ref key, ref v)); Marshal.ThrowExceptionForHR(store.Commit()); } finally { PropVariantClear(ref v); }',
  '  } finally { Marshal.ReleaseComObject(store); }',
  ' }',
  '}',
].join('\n');

/**
 * Makes the shortcut through WScript.Shell, twice: in the Start menu (ARIADNE_LNK) and on the desktop, and stamps each
 * with the app id (ARIADNE_APP_ID, from scripts/app-id.cjs) so Windows groups the taskbar button under ARIADNE's own
 * identity. A stamp that fails stops the script with its error: an unstamped shortcut is never left as if it worked.
 * The desktop is Windows' own Desktop folder (GetFolderPath), so a desktop OneDrive has moved is found. The paths and
 * the id go in as environment variables or come from Windows, never into the script's text, so a folder name with a
 * quote or a $ in it is only ever data.
 */
export const SHORTCUT_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  '$ProgressPreference = "SilentlyContinue"',
  'if (-not $env:ARIADNE_APP_ID) { throw "ARIADNE_APP_ID is not set" }',
  "Add-Type -TypeDefinition '" + STAMP_SOURCE + "'",
  '$shell = New-Object -ComObject WScript.Shell',
  "$places = @($env:ARIADNE_LNK, (Join-Path ([Environment]::GetFolderPath('Desktop')) 'ARIADNE.lnk'))",
  'foreach ($place in $places) {' +
    ' $s = $shell.CreateShortcut($place);' +
    ' $s.TargetPath = $env:ARIADNE_TARGET;' +
    ' $s.Arguments = $env:ARIADNE_ARGS;' +
    ' $s.WorkingDirectory = $env:ARIADNE_CWD;' +
    ' $s.Description = "ARIADNE";' +
    ' $s.IconLocation = $env:ARIADNE_ICON;' +
    ' $s.Save();' +
    ' [AriadneLnk]::Stamp($place, $env:ARIADNE_APP_ID)' +
    ' }',
].join('; ');

/**
 * The shortcut's settings, as the environment SHORTCUT_SCRIPT reads. The checkout argument is quoted. Its icon is
 * ARIADNE's own (build/icon.ico, made by npm run icons), not electron.exe's atom, and it carries ARIADNE's app id.
 */
export function shortcutEnv(checkout, appData) {
  const launch = launchOf(checkout, 'win32');
  return {
    ARIADNE_LNK: shortcutPath(appData),
    ARIADNE_TARGET: launch.file,
    ARIADNE_ARGS: launch.args.map((a) => `"${a}"`).join(' '),
    ARIADNE_CWD: launch.cwd,
    ARIADNE_ICON: win32.join(checkout, 'build', 'icon.ico'),
    ARIADNE_APP_ID: APP_ID,
  };
}

/** The name the ARIADNE MCP server is added under (src/core/reach.ts MCP_SERVER_NAME): its tools are mcp__ariadne__<tool>. */
export const MCP_NAME = 'ariadne';

/**
 * `claude mcp add`'s arguments for the ARIADNE MCP server: stdio, user scope (every project of Nick's), the checkout's
 * built dist/app/mcp.mjs run by `node` (the Node running setup). Options go before the name; the server's command after `--`.
 */
export function mcpAddArgs(checkout, node, platform) {
  const path = (platform || process.platform) === 'win32' ? win32 : posix;
  return ['mcp', 'add', '--transport', 'stdio', '--scope', 'user', MCP_NAME, '--', node, path.join(checkout, 'dist', 'app', 'mcp.mjs')];
}

/** The same as one line to type, each part with a space or a backslash in it quoted. */
export function mcpAddLine(checkout, node, platform) {
  return ['claude'].concat(mcpAddArgs(checkout, node, platform)).map((a) => (/[\s\\"]/.test(a) ? `"${a}"` : a)).join(' ');
}

/**
 * Offers the MCP server: always prints the command; only with a yes from the person running setup (tools.ask, which
 * there is only at an interactive terminal: npm run update's setup asks nothing) does it run it, through tools.claude.
 * Never fails setup: a no, no claude or a failed add only says so. It writes nothing to .claude/settings.json: the
 * docs (docs/pilot.md) say which tools to allow.
 */
async function offerMcp(tools) {
  const say = tools.say;
  const node = tools.nodePath || 'node';
  say('');
  say('ARIADNE MCP server (drive ARIADNE from your own Claude Code session): to add it, run');
  say(`  ${mcpAddLine(tools.checkout, node, tools.platform)}`);
  if (!tools.ask || !tools.claude) return;
  const yes = await tools.ask('Add it to Claude Code now? [y/N] ');
  if (!yes) {
    say('Not added. Run the line above whenever you want it.');
    return;
  }
  let code;
  try {
    code = await tools.claude(mcpAddArgs(tools.checkout, node, tools.platform));
  } catch (err) {
    say(`Couldn't run claude (${err && err.message ? err.message : String(err)}): run the line above yourself. Nothing else changed.`);
    return;
  }
  say(code === 0 ? 'Added: start a new Claude Code session and its tools are mcp__ariadne__…' : `claude mcp add failed (exit code ${code}): its reason is above. Nothing else changed.`);
}

/**
 * npm run setup, stage by stage, stopping at the first that fails. Returns the exit code.
 *
 * tools: say(line); nodeVersion (process.version, or null); gitVersion (git's version, or null); engines
 * (package.json's engines.node); npm(args) and node(args), each resolving to an exit code, output shown as it comes;
 * electronDir (node_modules/electron); fs (existsSync, readFileSync); platform; makeShortcut(), resolving to null or
 * why it failed. For the MCP server's offer: checkout (none: no offer), nodePath, and, only at an interactive terminal,
 * ask(question) resolving to yes or no and claude(args) resolving to an exit code.
 */
export async function runSetup(tools) {
  const say = tools.say;
  const problems = [checkNode(tools.nodeVersion, requiredNode(tools.engines)), checkGit(tools.gitVersion)].filter(Boolean);
  if (problems.length) {
    for (const p of problems) say(p);
    say('Nothing was installed.');
    return 1;
  }
  say(`Node ${String(tools.nodeVersion).replace(/^v/, '')} and git ${tools.gitVersion}: fine.`);

  // Plain npm ci: package.json's allowScripts approves electron's and esbuild's install scripts by version, and every
  // other package's stay blocked. Never --allow-scripts or --ignore-scripts here.
  say('Installing packages (npm ci)…');
  const ci = await tools.npm(['ci']);
  if (ci !== 0) {
    // On Windows a running ARIADNE holds Electron's files open, and npm ci can't replace them.
    say(`npm ci failed (exit code ${ci}): its reason is above. If ARIADNE is running, quit it first. Fix that, ${AGAIN}`);
    return 1;
  }

  let missing = electronFilesProblem(tools.electronDir, tools.fs);
  if (missing) {
    // Electron 45 has no install script: it downloads its binary on first use, through its own install.js.
    say(`Electron's files aren't there yet (${missing}): downloading them…`);
    await tools.node([join(tools.electronDir, 'install.js')]);
    missing = electronFilesProblem(tools.electronDir, tools.fs);
    if (missing) {
      say(
        `Electron's files are still missing: ${missing}. Its download failed, most likely the network or a proxy ` +
          `(its reason is above). Fix that, ${AGAIN}`,
      );
      return 1;
    }
  }
  say("Electron's files are there.");

  say('Building the app (npm run app:build)…');
  const build = await tools.npm(['run', 'app:build']);
  if (build !== 0) {
    say(`The app's build failed (exit code ${build}): its reason is above.`);
    return 1;
  }

  if (tools.platform !== 'win32') {
    say('Not Windows, so no Start menu shortcut: start ARIADNE with npm run app.');
    if (tools.checkout) await offerMcp(tools);
    say('ARIADNE is set up.');
    return 0;
  }
  const shortcut = await tools.makeShortcut();
  if (shortcut) {
    say(`Couldn't make the shortcuts: ${shortcut}. You can still start ARIADNE with npm run app.`);
    return 1;
  }
  if (tools.checkout) await offerMcp(tools);
  say('ARIADNE is set up. Start it from the Start menu or the desktop: ARIADNE.');
  return 0;
}
