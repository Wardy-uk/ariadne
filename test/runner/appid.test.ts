// A checkout's notifications say ARIADNE: the app id's name and icon in HKCU, written with reg.exe at each start.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { APP_ID, APP_NAME } from '../../src/app/about.js';
import { appIdKey, registerAppId } from '../../src/runner/appid.js';
import type { Exec } from '../../src/runner/exec.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function fakeReg(answer: (args: string[]) => { code: number; stdout?: string; stderr?: string } | Error): { exec: Exec; calls: [string, string[]][] } {
  const calls: [string, string[]][] = [];
  const exec: Exec = async (file, args) => {
    calls.push([file, args]);
    const a = answer(args);
    if (a instanceof Error) throw a;
    return { code: a.code, stdout: a.stdout ?? '', stderr: a.stderr ?? '' };
  };
  return { exec, calls };
}

describe('registerAppId', () => {
  it("writes the id's DisplayName and IconUri under HKCU's AppUserModelId key, overwriting", async () => {
    const { exec, calls } = fakeReg(() => ({ code: 0 }));
    expect(await registerAppId(exec, APP_ID, APP_NAME, 'C:\\a\\icons\\ariadne-256.png')).toBeNull();
    expect(appIdKey(APP_ID)).toBe('HKCU\\Software\\Classes\\AppUserModelId\\tech.nurtur.ariadne');
    expect(calls).toEqual([
      ['reg', ['add', 'HKCU\\Software\\Classes\\AppUserModelId\\tech.nurtur.ariadne', '/v', 'DisplayName', '/t', 'REG_SZ', '/d', 'ARIADNE', '/f']],
      ['reg', ['add', 'HKCU\\Software\\Classes\\AppUserModelId\\tech.nurtur.ariadne', '/v', 'IconUri', '/t', 'REG_SZ', '/d', 'C:\\a\\icons\\ariadne-256.png', '/f']],
    ]);
  });

  it("says why when reg refuses, and stops there", async () => {
    const { exec, calls } = fakeReg(() => ({ code: 1, stderr: 'ERROR: Access is denied.\r\n' }));
    expect(await registerAppId(exec, APP_ID, APP_NAME, 'x.png')).toBe("Windows didn't take DisplayName: ERROR: Access is denied.");
    expect(calls).toHaveLength(1);
  });

  it("says why when reg can't be run", async () => {
    const { exec } = fakeReg(() => new Error('spawn reg ENOENT'));
    expect(await registerAppId(exec, APP_ID, APP_NAME, 'x.png')).toBe("Windows didn't take DisplayName: spawn reg ENOENT");
  });
});

describe('main.ts', () => {
  it("registers ARIADNE's name for its app id from a checkout only, on Windows, with the notifications' icon", () => {
    const main = readFileSync(join(ROOT, 'src', 'app', 'main.ts'), 'utf8');
    expect(main).toContain("if (!installed && process.platform === 'win32') void registerAppId(exec, APP_ID, APP_NAME, notifyIcon);");
    expect(main.match(/registerAppId\(/g)).toHaveLength(1);
  });
});
