// ARIADNE's name on its Windows notifications, from a checkout.
//
// Windows heads a notification with the name it finds for the app's AppUserModelID: from a Start menu shortcut
// carrying that id, or from HKCU\Software\Classes\AppUserModelId\<id> (DisplayName, IconUri). An installed copy has
// the shortcut (electron-builder gives it the appId), so it needs nothing here. A checkout's shortcut, made by npm run
// setup through WScript.Shell, can't carry an id, so without this key its notifications would be headed by the raw id.
// A checkout writes the key with reg.exe at each start (as loginitem.ts writes the Run value): the same values each
// time, so it follows a moved checkout's icon.

import type { Exec } from './exec.js';

/** The registry key Windows reads an app id's notification name and icon from. */
export function appIdKey(id: string): string {
  return `HKCU\\Software\\Classes\\AppUserModelId\\${id}`;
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
