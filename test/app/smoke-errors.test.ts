// Under --smoke-check an error must reach the relaunch log, where the installer smoke check reads it, never a modal
// error box: dialog.showErrorBox blocks the main process, so the app writes nothing and the check only sees a timeout.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('errors under --smoke-check', () => {
  const main = readFileSync('src/app/main.ts', 'utf8').replace(/\r\n/g, '\n');
  const code = main.replace(/^\s*(\/\/|\/\*|\*).*$/gm, '');

  it("the uncaught-error handler's box is not used under --smoke-check", () => {
    const at = code.indexOf('const life = new AppLife(');
    const life = code.slice(at, code.indexOf('\n', at));
    expect(life).toMatch(/showError/);
    // The box is shown only when not smoke-checking; otherwise the error is a log line.
    expect(life).toMatch(/smoke/);
  });

  it("startUp's failure is not left to a box under --smoke-check", () => {
    const catchPart = code.slice(code.indexOf('.then(startUp)'), code.indexOf('async function startUp'));
    expect(catchPart).toMatch(/showErrorBox/);
    expect(catchPart).toMatch(/smoke/);
  });

  it('the flag is read before the life that uses it, and a smoke failure is a log line then exit 1', () => {
    expect(code.indexOf('const smoke = isSmokeCheck(')).toBeLessThan(code.indexOf('const life = new AppLife('));
    const fn = code.slice(code.indexOf('function smokeFailed'), code.indexOf('const life = new AppLife('));
    expect(fn).toMatch(/smokeExit\(`smoke-check: FAIL/);
    expect(fn).toMatch(/relaunchLog\(line\);\s*app\.exit\(1\)/);
  });
});
