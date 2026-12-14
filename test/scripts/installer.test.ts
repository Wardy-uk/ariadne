// The Windows installer (electron-builder.cjs, build/installer.nsh): per-user with a Start menu entry and an app id,
// the files claude, Claude Code and node read kept as real files, no data shipped, start at login on after a fresh
// install and left alone by an update, and an uninstaller that keeps the engineer's data unless asked, deleting it
// only through safe-remove. CI's smoke check (installer-smoke.test.ts) runs the real installer.

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { ICONS, trayIconFiles } from '../../src/app/about.js';

const require = createRequire(import.meta.url);
interface Config {
  appId: string;
  productName: string;
  asar: boolean;
  files: string[];
  directories: { output: string; buildResources: string };
  win: { target: { target: string; arch: string[] }[]; icon?: string };
  nsis: Record<string, unknown>;
  publish: unknown;
}
const config = require('../../electron-builder.cjs') as Config;
const nsh = readFileSync('build/installer.nsh', 'utf8');
const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string>; version: string };

/** Whether `files` (electron-builder's globs: `dir/**`, exact paths, and `!` exclusions) takes a path in the app. */
function packaged(path: string): boolean {
  const matches = (glob: string): boolean => (glob.endsWith('/**') ? path.startsWith(glob.slice(0, -2)) : glob.includes('*') ? new RegExp(`^${glob.replace(/\./g, '\\.').replace(/\*\*\//g, '(.*/)?').replace(/\*/g, '[^/]*')}$`).test(path) : path === glob);
  const included = config.files.filter((g) => !g.startsWith('!')).some(matches);
  const excluded = config.files.filter((g) => g.startsWith('!')).some((g) => matches(g.slice(1)));
  return included && !excluded;
}

describe('the installer settings', () => {
  it('is per-user (no admin prompt), one-click, with a Start menu entry named ARIADNE and an app id', () => {
    expect(config.appId).toBe('tech.nurtur.ariadne');
    expect(config.productName).toBe('ARIADNE');
    expect(config.win.target.map((t) => t.target)).toEqual(['nsis']);
    expect(config.nsis).toMatchObject({ oneClick: true, perMachine: false, createStartMenuShortcut: true, shortcutName: 'ARIADNE', include: 'build/installer.nsh' });
    expect(config.nsis['artifactName']).toBe('ARIADNE-Setup-${version}.exe');
  });

  it("uses ARIADNE's own icon, the .ico npm run icons makes, which is there", () => {
    expect(config.win.icon).toBe('build/icon.ico');
    expect(existsSync(config.win.icon ?? '')).toBe(true);
  });

  it('never publishes: no publish provider, and npm run dist builds with --publish never', () => {
    expect(config.publish).toBeNull();
    expect(pkg.scripts['dist']).toContain('--publish never');
    expect(pkg.scripts['dist']).toContain('--config electron-builder.cjs');
  });
});

describe("the files the app's scripts need", () => {
  it('ships plain files, not an asar archive', () => {
    expect(config.asar).toBe(false);
  });

  it("packages every path main.ts hands to claude, Claude Code, node and the window, under resources/app", () => {
    const main = readFileSync('src/app/main.ts', 'utf8');
    // Every join(root, ...) in main.ts: root is app.getAppPath(), resources/app in an installed copy.
    const paths = [...main.matchAll(/join\(root, ((?:'[^']+'(?:, )?)+)\)/g)].map((m) => [...(m[1] ?? '').matchAll(/'([^']+)'/g)].map((p) => p[1]).join('/'));
    expect(paths).toEqual(expect.arrayContaining(['hook/permission-request.mjs', 'method', 'scripts/safe-remove/safe-remove.cjs', 'dist/app/preload.cjs', 'dist/app/index.html']));
    expect(main).toContain('const root = app.getAppPath();');
    for (const path of paths) {
      // A folder (method) is packaged when a file in it is.
      const file = path.includes('.') ? path : `${path}/.claude-plugin/plugin.json`;
      // restart-self's relaunch runs only from a checkout, never an installed copy.
      if (path === 'scripts/relaunch.mjs') continue;
      expect(packaged(file), file).toBe(true);
    }
    for (const file of ['dist/app/main.mjs', 'dist/app/renderer.js', 'dist/app/styles.css', 'scripts/safe-remove/link-safe.cjs', 'package.json']) expect(packaged(file), file).toBe(true);
  });

  it("packages every icon file the app reads at run time (the window's, tray's, notifications' and About's)", () => {
    const main = readFileSync('src/app/main.ts', 'utf8');
    expect(main).toContain("const iconsDir = join(root, 'dist', 'app', 'icons');");
    const files = [ICONS.ico, ICONS.notify, ICONS.about, ...[false, true].flatMap((w) => Object.values(trayIconFiles(w)))];
    for (const file of files) expect(packaged(`dist/app/icons/${file}`), file).toBe(true);
  });

  it('packages no data file: no repos.json, jobs.sqlite, handover folder or node_modules', () => {
    for (const file of ['repos.json', 'jobs.sqlite', 'data/jobs.sqlite', '.work-loop/brief.md', 'node_modules/react/index.js', 'src/app/main.ts', 'test/x.test.ts', 'dist/app/main.mjs.map', 'release/installer/ARIADNE-Setup-0.1.0.exe']) {
      expect(packaged(file), file).toBe(false);
    }
    expect(config.directories.output).toBe('release/installer');
  });
});

describe('start at login', () => {
  it('is turned on by a fresh install only: an update (--updated) leaves it as the engineer left it', () => {
    const install = nsh.slice(nsh.indexOf('!macro customInstall'), nsh.indexOf('!macroend', nsh.indexOf('!macro customInstall')));
    expect(install).toMatch(/\$\{ifNot\} \$\{isUpdated\}\s+WriteRegStr HKCU "\$\{ARIADNE_RUN_KEY\}" "\$\{ARIADNE_RUN_VALUE\}" '"\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}"'\s+\$\{endIf\}/);
    expect(nsh).toContain('!define ARIADNE_RUN_KEY "Software\\Microsoft\\Windows\\CurrentVersion\\Run"');
    expect(nsh).toContain('!define ARIADNE_RUN_VALUE "ARIADNE"');
  });

  it('is taken away by a real uninstall, never by the one an update runs', () => {
    const un = nsh.slice(nsh.indexOf('!macro customUnInstall'));
    expect(un).toMatch(/^!macro customUnInstall\s+\$\{ifNot\} \$\{isUpdated\}\s+DeleteRegValue HKCU "\$\{ARIADNE_RUN_KEY\}" "\$\{ARIADNE_RUN_VALUE\}"/);
  });
});

describe('the uninstaller and the engineer\'s data', () => {
  const un = nsh.slice(nsh.indexOf('!macro customUnInstall'));

  it('keeps the data on an update: everything is inside ${ifNot} ${isUpdated}', () => {
    const body = un.slice(0, un.indexOf('!macroend'));
    expect(body.trim().split('\n')[1]?.trim()).toBe('${ifNot} ${isUpdated}');
    expect(body.trimEnd().split('\n').at(-1)?.trim()).toBe('${endIf}');
  });

  it('asks only when the engineer ran it, with No as the default; a silent uninstall never asks and keeps the data', () => {
    // The question is only on the branch with no /S on the command line.
    expect(un).toMatch(/\$\{GetOptions\} \$R0 "\/S" \$R1\s+\$\{If\} \$\{Errors\}\s+StrCpy \$ariadneAsk "1"\s+MessageBox MB_YESNO\|MB_ICONQUESTION\|MB_DEFBUTTON2 "Also delete your ARIADNE data\?/);
    // No (the default) skips the one line that says yes; no /SD, so the one-click uninstaller's silence can't answer it.
    expect(un).toMatch(/IDNO \+2\s+StrCpy \$ariadneDelete "1"/);
    expect(un).not.toMatch(/MessageBox MB_YESNO[^\n]*\/SD/);
    // It starts at no, and only Yes or --delete-ariadne-data turn it to yes.
    expect(un).toContain('StrCpy $ariadneDelete "0"');
    expect(un.match(/StrCpy \$ariadneDelete "1"/g)).toHaveLength(2);
    expect(un).toMatch(/\$\{GetOptions\} \$R0 "--delete-ariadne-data" \$R1\s+\$\{IfNot\} \$\{Errors\}\s+StrCpy \$ariadneDelete "1"/);
    expect(un).toContain('That is your jobs and their history, your repo list, the job folders, and the repos ARIADNE cloned for you, which may hold work you haven\'t pushed.');
  });

  it('on Yes deletes both data folders, only through safe-remove run on the app as node, never RMDir', () => {
    expect(un).toMatch(/\$\{If\} \$ariadneDelete == "1"\s+!insertmacro ariadneRemoveData "\$LOCALAPPDATA\\work-loop"\s+!insertmacro ariadneRemoveData "\$APPDATA\\work-loop"\s+\$\{EndIf\}/);
    const remove = nsh.slice(nsh.indexOf('!macro ariadneRemoveData'), nsh.indexOf('!macroend', nsh.indexOf('!macro ariadneRemoveData')));
    expect(remove).toContain('SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", t "1")');
    expect(remove).toContain(`nsExec::ExecToLog '"$INSTDIR\\\${APP_EXECUTABLE_FILENAME}" "\${ARIADNE_SAFE_REMOVE}" "\${DIR}"'`);
    expect(nsh).toContain('!define ARIADNE_SAFE_REMOVE "$INSTDIR\\resources\\app\\scripts\\safe-remove\\safe-remove.cjs"');
    // Code, not the comments: no recursive delete of any kind.
    const code = nsh.replace(/^\s*;.*$/gm, '');
    expect(code).not.toMatch(/RMDir|Delete\s+\/r|rd \/s|rmdir \/s/i);
    // electron-builder's own app-data delete (a recursive RMDir) is off.
    expect(config.nsis['deleteAppDataOnUninstall']).toBe(false);
  });
});
