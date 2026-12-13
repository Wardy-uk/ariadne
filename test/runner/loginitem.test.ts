// Start ARIADNE when I sign in to Windows (R1: starting at login, optional, on by default). The switch on the Setup
// screen reads and writes the one HKCU Run value the installer writes, through reg.exe; a fake reg holds the value.

import { describe, expect, it } from 'vitest';
import type { Exec } from '../../src/runner/exec.js';
import { LoginItem, RUN_KEY, RUN_VALUE, runValueOf } from '../../src/runner/loginitem.js';

const EXE = 'C:\\Users\\pilot\\AppData\\Local\\Programs\\work-loop\\ARIADNE.exe';

/** reg.exe over one value: query, add and delete, as Windows answers them. */
function fakeReg(start: string | null, opts: { refuse?: boolean } = {}) {
  let value = start;
  const calls: string[][] = [];
  const exec: Exec = async (file, args) => {
    calls.push([file, ...args]);
    expect(file).toBe('reg');
    expect(args[1]).toBe(RUN_KEY);
    if (opts.refuse && args[0] !== 'query') return { code: 1, stdout: '', stderr: 'ERROR: Access is denied.\r\n' };
    if (args[0] === 'query') {
      return value === null
        ? { code: 1, stdout: '', stderr: 'ERROR: The system was unable to find the specified registry key or value.\r\n' }
        : { code: 0, stdout: `\r\n${RUN_KEY}\r\n    ${RUN_VALUE}    REG_SZ    ${value}\r\n\r\n`, stderr: '' };
    }
    if (args[0] === 'add') {
      value = args[args.indexOf('/d') + 1] ?? null;
      return { code: 0, stdout: 'The operation completed successfully.\r\n', stderr: '' };
    }
    if (args[0] === 'delete') {
      if (value === null) return { code: 1, stdout: '', stderr: 'ERROR: The system was unable to find the specified registry key or value.\r\n' };
      value = null;
      return { code: 0, stdout: 'The operation completed successfully.\r\n', stderr: '' };
    }
    throw new Error(`unexpected reg ${args[0]}`);
  };
  return { exec, calls, value: () => value };
}

describe('start at login', () => {
  it("reads reg's answer: the value when ARIADNE is there, null when reg finds none", () => {
    expect(runValueOf(0, `\r\n${RUN_KEY}\r\n    ARIADNE    REG_SZ    "${EXE}"\r\n`)).toBe(`"${EXE}"`);
    expect(runValueOf(1, '')).toBeNull();
    expect(runValueOf(0, `\r\n${RUN_KEY}\r\n    OneDrive    REG_SZ    "C:\\x\\OneDrive.exe"\r\n`)).toBeNull();
    expect(runValueOf(0, `    ARIADNE-old    REG_SZ    x\r\n`)).toBeNull();
  });

  it('is on when the installer wrote the value, and off once it is gone', async () => {
    expect(await new LoginItem(fakeReg(`"${EXE}"`).exec, EXE).get()).toBe(true);
    expect(await new LoginItem(fakeReg(null).exec, EXE).get()).toBe(false);
  });

  it('turning it on writes the installed exe, quoted, as the installer does; off deletes the value', async () => {
    const reg = fakeReg(null);
    const item = new LoginItem(reg.exec, EXE);
    expect(await item.set(true)).toBeNull();
    expect(reg.value()).toBe(`"${EXE}"`);
    expect(reg.calls[0]).toEqual(['reg', 'add', RUN_KEY, '/v', 'ARIADNE', '/t', 'REG_SZ', '/d', `"${EXE}"`, '/f']);
    expect(await item.get()).toBe(true);
    expect(await item.set(false)).toBeNull();
    expect(reg.value()).toBeNull();
    expect(await item.get()).toBe(false);
  });

  it('turning it off when it is already off is fine, not an error', async () => {
    expect(await new LoginItem(fakeReg(null).exec, EXE).set(false)).toBeNull();
  });

  it("says why when Windows refuses, and a reg that can't start reads as off", async () => {
    expect(await new LoginItem(fakeReg(null, { refuse: true }).exec, EXE).set(true)).toBe("Windows didn't take it: ERROR: Access is denied.");
    const broken: Exec = async () => {
      throw new Error('spawn reg ENOENT');
    };
    expect(await new LoginItem(broken, EXE).get()).toBe(false);
    expect(await new LoginItem(broken, EXE).set(true)).toBe("Windows didn't take it: spawn reg ENOENT");
  });
});
