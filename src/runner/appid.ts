// ARIADNE's name on its Windows notifications, from a checkout.
//
// Windows heads a notification with the name it finds for the app's AppUserModelID: from a Start menu shortcut
// carrying that id, or from HKCU\Software\Classes\AppUserModelId\<id> (DisplayName, IconUri). An installed copy has
// the shortcut (electron-builder gives it the appId), so it needs nothing here. A checkout's shortcut, made by npm run
// setup, is stamped with the id too (setup-lib.mjs's SHORTCUT_SCRIPT), but a checkout started any other way has no such
// shortcut, so without this key its notifications would be headed by the raw id. A checkout writes the key with reg.exe
// at each start (as loginitem.ts writes the Run value): the same values each time, so it follows a moved checkout's
// icon. It also deletes the key of the id ARIADNE used before (scripts/app-id.cjs), that exact key and nothing else.

import type { Exec } from './exec.js';

/** The registry key Windows reads an app id's notification name and icon from. */
export function appIdKey(id: string): string {
  return `HKCU\\Software\\Classes\\AppUserModelId\\${id}`;
}

/**
 * Deletes that id's key, and only that one (`reg delete <key> /f`, one command). A key that isn't there is fine.
 * Returns why not, in one line, or null.
 */
export async function removeAppId(exec: Exec, id: string): Promise<string | null> {
  try {
    const r = await exec('reg', ['delete', appIdKey(id), '/f']);
    if (r.code === 0) return null;
    const why = (r.stderr || r.stdout).trim().split(/\r?\n/)[0] || `reg exited ${r.code}`;
    // reg says "ERROR: The system was unable to find the specified registry key or value." (exit 1).
    if (/unable to find the specified registry key/i.test(why)) return null;
    return `Windows didn't remove the old app id's key: ${why}`;
  } catch (err) {
    return `Windows didn't remove the old app id's key: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** Writes the id's DisplayName and IconUri (the icon file's full path). Returns why not, or null. */
export async function registerAppId(exec: Exec, id: string, name: string, iconPath: string): Promise<string | null> {
  const key = appIdKey(id);
  for (const [value, data] of [
    ['DisplayName', name],
    ['IconUri', iconPath],
  ] as const) {
    try {
      const r = await exec('reg', ['add', key, '/v', value, '/t', 'REG_SZ', '/d', data, '/f']);
      if (r.code !== 0) return `Windows didn't take ${value}: ${(r.stderr || r.stdout).trim().split(/\r?\n/)[0] || `reg exited ${r.code}`}`;
    } catch (err) {
      return `Windows didn't take ${value}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  return null;
}

/** The name Electron gives the Start menu shortcut it makes when a notification is first shown (the exe's name). */
export const TOAST_SHORTCUT = 'Electron.lnk';

/** What a shortcut file says, as Electron's shell.readShortcutLink gives it (null when it can't be read). */
export interface ShortcutRead {
  target: string;
  appUserModelId: string;
}

export interface ToastShortcutTools {
  read(path: string): ShortcutRead | null;
  remove(path: string): void;
}

const same = (a: string, b: string): boolean => a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase();

/**
 * Showing a notification makes Electron write Start menu\Programs\Electron.lnk carrying the app's id and no icon of its
 * own. Windows then takes the taskbar button's icon from it, a little after the start (17 Dec 2026: the thread ball
 * turned back into the atom about 30 seconds in). It is removed here, and only when the file's target is this very
 * electron.exe and its id is ARIADNE's: another Electron app's shortcut is never touched. Returns whether it removed one.
 */
export function dropToastShortcut(programsDir: string, exePath: string, appId: string, tools: ToastShortcutTools): boolean {
  const path = `${programsDir.replace(/[\\/]+$/, '')}\\${TOAST_SHORTCUT}`;
  const read = tools.read(path);
  if (!read || read.appUserModelId !== appId || !same(read.target, exePath)) return false;
  try {
    tools.remove(path);
    return true;
  } catch {
    return false;
  }
}
