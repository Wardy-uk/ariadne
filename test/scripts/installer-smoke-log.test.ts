// The smoke check's log filter catches the lines the installed app really writes when a file is missing.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { logProblems } from '../../scripts/installer-smoke-lib.mjs';

describe('logProblems on the app\'s own lines', () => {
  it("fails on main.ts's missing window icon line (a missing file in the installed copy)", () => {
    const main = readFileSync('src/app/main.ts', 'utf8');
    // The line main.ts writes to the relaunch log when the installed icon file is missing.
    expect(main).toContain("relaunchLog(`the window icon didn't load from ${windowIconPath}: the taskbar will show Electron's`)");
    const line = "the window icon didn't load from C:\\ci\\ARIADNE\\resources\\app\\dist\\app\\icons\\ariadne.ico: the taskbar will show Electron's";
    expect(logProblems(`${line}\nsmoke-check: ok\n`)).toEqual([line]);
  });
});
