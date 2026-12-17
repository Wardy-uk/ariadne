// A notification makes Electron write Electron.lnk (ARIADNE's id, electron.exe's atom) into the Start menu, and the
// taskbar button then takes the atom. It is removed, and only that file, only when it is provably ARIADNE's own.

import { describe, expect, it } from 'vitest';
import { APP_ID } from '../../src/app/about.js';
import { TOAST_SHORTCUT, dropToastShortcut, type ShortcutRead } from '../../src/runner/appid.js';

const PROGRAMS = 'C:\\Users\\x\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs';
const EXE = 'C:\\Users\\x\\Claude\\work-loop\\node_modules\\electron\\dist\\electron.exe';

function tools(read: ShortcutRead | null): { removed: string[]; read: (p: string) => ShortcutRead | null; remove: (p: string) => void } {
  const removed: string[] = [];
  return { removed, read: () => read, remove: (p) => void removed.push(p) };
}

describe('dropToastShortcut', () => {
  it('removes Electron.lnk when it points at this electron.exe and carries ARIADNE\'s id', () => {
    const t = tools({ target: EXE, appUserModelId: APP_ID });
    expect(dropToastShortcut(PROGRAMS, EXE, APP_ID, t)).toBe(true);
    expect(t.removed).toEqual([`${PROGRAMS}\\${TOAST_SHORTCUT}`]);
  });

  it('matches the target without regard to case or slash direction', () => {
    const t = tools({ target: EXE.toLowerCase().replace(/\\/g, '/'), appUserModelId: APP_ID });
    expect(dropToastShortcut(PROGRAMS, EXE, APP_ID, t)).toBe(true);
  });

  it("leaves another Electron app's shortcut alone (a different exe or a different id)", () => {
    const other = tools({ target: 'C:\\Users\\x\\Claude\\nuero\\saim\\node_modules\\electron\\dist\\electron.exe', appUserModelId: APP_ID });
    expect(dropToastShortcut(PROGRAMS, EXE, APP_ID, other)).toBe(false);
    const otherId = tools({ target: EXE, appUserModelId: 'some.other.app' });
    expect(dropToastShortcut(PROGRAMS, EXE, APP_ID, otherId)).toBe(false);
    expect(other.removed).toEqual([]);
    expect(otherId.removed).toEqual([]);
  });

  it('does nothing when the file is missing or unreadable, and never throws when the removal fails', () => {
    expect(dropToastShortcut(PROGRAMS, EXE, APP_ID, tools(null))).toBe(false);
    const failing = { read: () => ({ target: EXE, appUserModelId: APP_ID }), remove: () => { throw new Error('in use'); } };
    expect(dropToastShortcut(PROGRAMS, EXE, APP_ID, failing)).toBe(false);
  });
});
