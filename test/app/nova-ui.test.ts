// The window's side of NOVA sync (rule D49: no setting without a screen): the banner's one "Sign in to NOVA" button,
// Options' NOVA section, the settings behind the address box, and that nothing here can carry the token.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bannerOf } from '../../src/app/banner.js';
import { novaRowOf } from '../../src/app/options.js';
import { CHANNELS } from '../../src/app/api.js';
import type { NovaState } from '../../src/core/novasync.js';
import { readNovaAddress, saveNovaAddress, settingsPath } from '../../src/runner/settings.js';

const state = (over: Partial<NovaState>): NovaState => ({ status: 'ok', why: null, queued: 0, signedIn: true, ...over });
const bannerNote = (nova: NovaState | undefined) => bannerOf({ jobs: [], runs: [], activity: {}, usage: null, ...(nova ? { nova } : {}), now: Date.parse('2026-12-19T10:00:00Z') }).nova;

describe('the banner (check 14)', () => {
  it('shows one Sign in to NOVA note when NOVA refused the token or none is held, and nothing otherwise', () => {
    expect(bannerNote(state({ status: 'refused', signedIn: false, queued: 12 }))).toMatchObject({ text: 'Sign in to NOVA' });
    expect(bannerNote(state({ status: 'signed-out', signedIn: false }))).toMatchObject({ text: 'Sign in to NOVA' });
    for (const s of [state({}), state({ status: 'unreached', why: 'down' }), state({ status: 'off', signedIn: false }), undefined]) expect(bannerNote(s)).toBeNull();
  });

  it('Banner.tsx draws it as one button that calls the sign-in through the API, and Options.tsx has the same call', () => {
    const banner = readFileSync('src/app/renderer/Banner.tsx', 'utf8');
    expect(banner).toContain('view.nova &&');
    expect(banner).toContain('api.novaSignIn');
    expect(banner.match(/novaSignIn\?\.\(\)/g)).toHaveLength(1);
    const options = readFileSync('src/app/renderer/Options.tsx', 'utf8');
    expect(options).toContain('api.novaSignIn()');
    expect(options).toContain('api.novaSignOut()');
    expect(options).toContain('api.novaSaveAddress(novaAddress)');
    expect(options).toContain('Sign in to NOVA');
  });
});

describe("Options' NOVA section (check 14)", () => {
  it('with sync off there is no button; signed out or refused it offers Sign in to NOVA; signed in it offers Sign out', () => {
    expect(novaRowOf({ address: null, state: state({ status: 'off', signedIn: false }) })).toEqual({ status: 'Sync is off: no NOVA address is set.', button: null });
    expect(novaRowOf({ address: 'https://nova.example', state: state({ status: 'signed-out', signedIn: false }) })).toEqual({ status: 'Not signed in.', button: 'sign-in' });
    expect(novaRowOf({ address: 'https://nova.example', state: state({ status: 'refused', signedIn: false, queued: 4 }) }).button).toBe('sign-in');
    expect(novaRowOf({ address: 'https://nova.example', state: state({ queued: 2 }) })).toEqual({ status: 'Signed in: 2 updates waiting to send.', button: 'sign-out' });
    expect(novaRowOf({ address: 'https://nova.example', state: state({ status: 'unreached', why: 'down' }) }).button).toBe('sign-out');
  });
});

describe('the NOVA address setting (check 6)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'work-loop-nova-settings-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('is saved as its origin, read back, kept beside other settings, and removed when blank', () => {
    expect(readNovaAddress(dir)).toBeNull();
    expect(saveNovaAddress(dir, 'https://nova.example/some/path')).toBeNull();
    expect(readNovaAddress(dir)).toBe('https://nova.example');
    expect(saveNovaAddress(dir, 'http://127.0.0.1:3100')).toBeNull();
    expect(readNovaAddress(dir)).toBe('http://127.0.0.1:3100');
    expect(saveNovaAddress(dir, '')).toBeNull();
    expect(readNovaAddress(dir)).toBeNull();
    expect(JSON.parse(readFileSync(settingsPath(dir), 'utf8'))).toEqual({});
  });

  it('refuses a non-URL, http elsewhere and ftp in one line, and writes nothing', () => {
    expect(saveNovaAddress(dir, 'https://nova.example')).toBeNull();
    const before = readFileSync(settingsPath(dir), 'utf8');
    for (const bad of ['nova', 'http://nova.example', 'ftp://nova.example', 'https://u:p@nova.example', 42]) {
      const why = saveNovaAddress(dir, bad);
      expect(why, String(bad)).toEqual(expect.any(String));
      expect(why).not.toContain('\n');
    }
    expect(readFileSync(settingsPath(dir), 'utf8')).toBe(before);
    expect(readNovaAddress(dir)).toBe('https://nova.example');
  });

  it('a value edited by hand that is not a valid address reads as off', () => {
    saveNovaAddress(dir, 'https://nova.example');
    const file = settingsPath(dir);
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    raw.novaAddress = 'http://nova.example';
    writeFileSync(file, JSON.stringify(raw));
    expect(readNovaAddress(dir)).toBeNull();
  });
});

describe('the wiring carries state, never the token', () => {
  it('the API and its channels have the three NOVA calls, and the state types have no token field', () => {
    expect(CHANNELS.novaSaveAddress).toBe('work-loop:nova-save-address');
    expect(CHANNELS.novaSignIn).toBe('work-loop:nova-sign-in');
    expect(CHANNELS.novaSignOut).toBe('work-loop:nova-sign-out');
    const preload = readFileSync('src/app/preload.ts', 'utf8');
    for (const call of ['novaSaveAddress', 'novaSignIn', 'novaSignOut']) expect(preload).toContain(`${call}:`);
    const core = readFileSync('src/core/novasync.ts', 'utf8');
    const stateType = /export interface NovaState \{[^}]*\}/.exec(core)?.[0] ?? '';
    expect(stateType.replace(/\/\*\*[^]*?\*\//g, '')).not.toMatch(/token/i);
  });

  it("main.ts keeps the token in safeStorage only, stops the sync at quit, and uses no timer of its own for it", () => {
    const main = readFileSync('src/app/main.ts', 'utf8');
    expect(main).toContain('safeStorage.encryptString');
    expect(main).toContain("{ name: 'NOVA sync', stop: () => nova.stop() }");
    expect(main).toContain('life.every(60_000, () => void nova.flush())');
    expect(main).not.toMatch(/setTimeout\(|setInterval\(/);
    // The IPC replies are a reason or null: the sign-in handler returns `why`, never a token.
    expect(main).toMatch(/CHANNELS\.novaSignIn, async \(\): Promise<string \| null>/);
  });
});
