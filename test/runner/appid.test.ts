// A checkout's notifications say ARIADNE: the app id's name and icon in HKCU, written with reg.exe at each start.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { APP_ID, APP_NAME, PREVIOUS_APP_ID } from '../../src/app/about.js';
import { appIdKey, registerAppId, removeAppId } from '../../src/runner/appid.js';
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
    const key = `HKCU\\Software\\Classes\\AppUserModelId\\${APP_ID}`;
    expect(appIdKey(APP_ID)).toBe(key);
    expect(calls).toEqual([
      ['reg', ['add', key, '/v', 'DisplayName', '/t', 'REG_SZ', '/d', 'ARIADNE', '/f']],
      ['reg', ['add', key, '/v', 'IconUri', '/t', 'REG_SZ', '/d', 'C:\\a\\icons\\ariadne-256.png', '/f']],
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

describe('removeAppId', () => {
  it('runs one reg delete, for the old id\'s exact key, and nothing else', async () => {
    const { exec, calls } = fakeReg(() => ({ code: 0 }));
    expect(await removeAppId(exec, PREVIOUS_APP_ID)).toBeNull();
    expect(PREVIOUS_APP_ID).toBe('tech.nurtur.ariadne');
    expect(calls).toEqual([['reg', ['delete', 'HKCU\\Software\\Classes\\AppUserModelId\\tech.nurtur.ariadne', '/f']]]);
  });

  it('counts a key that is not there as done', async () => {
    const { exec, calls } = fakeReg(() => ({ code: 1, stderr: 'ERROR: The system was unable to find the specified registry key or value.\r\n' }));
    expect(await removeAppId(exec, PREVIOUS_APP_ID)).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('says why in one line for any other refusal', async () => {
    const { exec } = fakeReg(() => ({ code: 1, stderr: 'ERROR: Access is denied.\r\nmore\r\n' }));
    expect(await removeAppId(exec, PREVIOUS_APP_ID)).toBe("Windows didn't remove the old app id's key: ERROR: Access is denied.");
  });

  it("says why when reg can't be run", async () => {
    const { exec } = fakeReg(() => new Error('spawn reg ENOENT'));
    expect(await removeAppId(exec, PREVIOUS_APP_ID)).toBe("Windows didn't remove the old app id's key: spawn reg ENOENT");
  });
});

describe('main.ts', () => {
  const main = readFileSync(join(ROOT, 'src', 'app', 'main.ts'), 'utf8');

  it("removes the old id's key, then registers ARIADNE's name for the new one, from a checkout only, on Windows", () => {
    expect(main).toContain("if (!installed && process.platform === 'win32') {");
    expect(main.match(/removeAppId\(/g)).toHaveLength(1);
    expect(main.match(/registerAppId\(/g)).toHaveLength(1);
    const gone = main.indexOf('removeAppId(exec, PREVIOUS_APP_ID)');
    const written = main.indexOf('registerAppId(exec, APP_ID, APP_NAME, notifyIcon)');
    expect(gone).toBeGreaterThan(main.indexOf("if (!installed && process.platform === 'win32') {"));
    expect(written).toBeGreaterThan(gone);
    // `await` on the removal, so the delete has finished before the write begins.
    expect(main).toContain('await removeAppId(exec, PREVIOUS_APP_ID)');
  });
});
