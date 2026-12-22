// The browser sign-in to NOVA and what is done with the token it hands back: kept only encrypted, sent only to the
// configured address, renewed silently when a day old, a refusal queuing with one banner, a new sign-in replaying the
// queue in order, and signing out deleting it. A fake NOVA, a fake vault and a fake browser; never the real ones.

import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bannerOf } from '../../src/app/banner.js';
import { type Job, createJob } from '../../src/core/job.js';
import { RENEW_AFTER_MS, isLoopbackReturn } from '../../src/core/novasync.js';
import { NO_VAULT, QUEUE_FILE, TOKEN_FILE, TOKEN_META_FILE } from '../../src/runner/novasync.js';
import { saveNovaAddress } from '../../src/runner/settings.js';
import { filesUnder, novaWorld } from '../helpers/fake-nova.js';

vi.setConfig({ testTimeout: 20_000 });

const TOKEN = 'tok-9f3a7c21-first-sign-in';
const TOKEN2 = 'tok-b81e44d0-second-sign-in';
const RENEWED = 'tok-0c5d19ee-renewed-token';
const T = '2026-12-19T10:00:00.000Z';

const job = (id: string, over: Partial<Job> = {}): Job => ({
  ...createJob({ id, request: `Request of ${id}`, kind: 'build', repoPath: 'C:/r/demo', baseBranch: 'main' }, T),
  title: `Title of ${id}`,
  ...over,
});
const stages = ['queued', 'understanding', 'plan', 'building', 'review', 'pr'] as const;

type World = Awaited<ReturnType<typeof novaWorld>>;
let w: World;
afterEach(async () => {
  vi.restoreAllMocks();
  await w?.cleanup();
});

/** Whether a TCP connection to 127.0.0.1:`port` is refused (nothing listens there). */
const refused = (port: number, host = '127.0.0.1'): Promise<boolean> =>
  new Promise((resolve) => {
    const s = connect({ port, host });
    s.once('connect', () => {
      s.destroy();
      resolve(false);
    });
    s.once('error', () => resolve(true));
  });

/** The loopback a sign-in is listening on, from the URL the fake browser was opened on. */
const returnOf = (url: string): { href: string; port: number } => {
  const href = new URL(url).searchParams.get('return') ?? '';
  return { href, port: Number(new URL(href).port) };
};

/** Waits until the fake browser has been opened `n` times. */
const opened = async (n: number): Promise<void> => {
  for (let i = 0; i < 200 && w.opened.length < n; i++) await new Promise((r) => setTimeout(r, 10));
  expect(w.opened.length).toBeGreaterThanOrEqual(n);
};

describe('signing in through the browser (check 7)', () => {
  it('opens the browser on <address>/api/auth/sso/login with a return of http://127.0.0.1:<port>/, and stores the token that comes back', async () => {
    w = await novaWorld();
    expect(await w.signInWith(TOKEN)).toBeNull();
    expect(w.opened).toHaveLength(1);
    const url = new URL(w.opened[0] ?? '');
    expect(url.origin).toBe(w.nova.address);
    expect(url.pathname).toBe('/api/auth/sso/login');
    const back = returnOf(w.opened[0] ?? '');
    expect(isLoopbackReturn(back.href)).toBe(true);
    expect(w.sync.state()).toMatchObject({ status: 'ok', signedIn: true });
  });

  it('a request with no token, on another path, by another method or with another Host does not sign in; the right one does, once', async () => {
    w = await novaWorld();
    const signing = w.sync.signIn();
    await opened(1);
    const { href, port } = returnOf(w.opened[0] ?? '');

    expect((await fetch(href)).status).toBe(400);
    expect((await fetch(`${href}elsewhere?token=${TOKEN}`)).status).toBe(400);
    expect((await fetch(`${href}?token=short`)).status).toBe(400);
    expect((await fetch(`${href}?token=${TOKEN}`, { method: 'POST' })).status).toBe(400);
    const rebinding = await new Promise<number>((resolve) => {
      const s = connect({ port, host: '127.0.0.1' }, () => s.write(`GET /?token=${TOKEN} HTTP/1.1\r\nHost: evil.test:${port}\r\nConnection: close\r\n\r\n`));
      let text = '';
      s.on('data', (d) => (text += d.toString()));
      s.on('close', () => resolve(Number(/HTTP\/1\.1 (\d+)/.exec(text)?.[1])));
    });
    expect(rebinding).toBe(400);
    expect(w.sync.state().status).toBe('signed-out');
    expect(filesUnder(w.dir)).toEqual([]);

    const ok = await fetch(`${href}?token=${TOKEN}`);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain('you can close this tab');
    expect(await signing).toBeNull();
    expect(w.sync.state().status).toBe('ok');
    expect(w.vault.encrypted).toEqual([TOKEN]);
  });

  it('the listener closes after the one token, so a second token (or anything) finds nothing there', async () => {
    w = await novaWorld();
    const signing = w.sync.signIn();
    await opened(1);
    const { href, port } = returnOf(w.opened[0] ?? '');
    await fetch(`${href}?token=${TOKEN}`);
    expect(await signing).toBeNull();
    expect(await refused(port)).toBe(true);
    expect(w.vault.encrypted).toEqual([TOKEN]);
  });

  it('listens on the loopback only: no other address of this computer answers on that port', async () => {
    w = await novaWorld();
    const signing = w.sync.signIn();
    await opened(1);
    const { port } = returnOf(w.opened[0] ?? '');
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((i) => i && i.family === 'IPv4' && !i.internal);
    if (lan) expect(await refused(port, lan.address)).toBe(true);
    expect(await refused(port)).toBe(false);
    w.sync.stop();
    expect(await signing).toMatch(/closing/);
  });

  it('closes on a timeout, saying so, and signing in again opens a new one', async () => {
    w = await novaWorld({ signInWaitMs: 100 });
    const why = await w.sync.signIn();
    expect(why).toMatch(/wasn't finished in time/);
    expect(await refused(returnOf(w.opened[0] ?? '').port)).toBe(true);
    expect(w.sync.state().status).toBe('signed-out');
    expect(await w.signInWith(TOKEN)).toBeNull();
    expect(w.opened).toHaveLength(2);
  });

  it('closes on stop(), and a second click replaces the first sign-in rather than leaving two listening', async () => {
    w = await novaWorld();
    const first = w.sync.signIn();
    await opened(1);
    const second = w.sync.signIn();
    expect(await first).toMatch(/replaced/);
    await opened(2);
    const stale = returnOf(w.opened[0] ?? '').port;
    const live = returnOf(w.opened[1] ?? '').port;
    expect(await refused(stale)).toBe(true);
    expect(await refused(live)).toBe(false);
    w.sync.stop();
    expect(await second).toMatch(/closing/);
    expect(await refused(live)).toBe(true);
  });

  it('a sign-in whose address was changed meanwhile is dropped: the token is not kept for the other address', async () => {
    w = await novaWorld();
    const signing = w.sync.signIn();
    await opened(1);
    const other = await w.another();
    w.state.address = other.address;
    await fetch(`${returnOf(w.opened[0] ?? '').href}?token=${TOKEN}`);
    expect(await signing).toMatch(/address changed/);
    expect(filesUnder(w.dir)).toEqual([]);
  });
});

describe('the token is stored encrypted and never shown (check 8)', () => {
  it('it is in no file, log, view or error text in plain text, through sign-in, sending, renewing, a refusal and an outage', async () => {
    const log = [vi.spyOn(console, 'log'), vi.spyOn(console, 'info'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(console, 'debug')];
    w = await novaWorld();
    expect(saveNovaAddress(w.dir, w.nova.address)).toBeNull();
    const seen: string[] = [];
    const look = (): void => {
      const s = w.sync.state();
      seen.push(JSON.stringify(s), JSON.stringify(bannerOf({ jobs: [], runs: [], activity: {}, usage: null, nova: s, now: Date.now() })));
    };

    expect(await w.signInWith(TOKEN)).toBeNull();
    look();
    w.sync.report([job('j1', { stage: 'building' })], () => []);
    await w.sync.flush();
    look();
    // A day on: renewed.
    w.nova.answers['/api/dev-jobs/renew'] = { status: 200, body: { token: RENEWED } };
    w.state.clock += RENEW_AFTER_MS + 1000;
    w.sync.report([job('j1', { stage: 'review' })], () => []);
    await w.sync.flush();
    look();
    // An outage, and a NOVA error that echoes the token back in its body.
    w.nova.answers['/api/dev-jobs/events'] = { status: 500, body: { error: `bad ${RENEWED} ${TOKEN}` } };
    w.sync.report([job('j1', { stage: 'pr' })], () => []);
    await w.sync.flush();
    look();
    // A refusal.
    w.nova.answers['/api/dev-jobs/events'] = { status: 401, body: { error: `expired ${RENEWED}` } };
    await w.sync.flush();
    look();
    // A sign-in that is abandoned: its reason is one line too.
    const abandoned = w.sync.signIn();
    await opened(2);
    w.sync.stop();
    seen.push((await abandoned) ?? '');
    look();

    // The vault was used, with the real tokens, and its ciphertext is what is on disk.
    expect(w.vault.encrypted).toEqual([TOKEN, RENEWED]);
    const files = filesUnder(w.dir);
    expect(files.map((f) => f.file.split(/[\\/]/).pop()).sort()).toEqual(['nova-queue.json', 'nova-token.bin', 'nova-token.json', 'settings.json']);
    for (const { file, bytes } of files) {
      for (const t of [TOKEN, TOKEN2, RENEWED]) {
        expect(bytes.includes(t), `${file} holds ${t}`).toBe(false);
        expect(bytes.includes(Buffer.from([...t].reverse().join(''))) && !file.endsWith(TOKEN_FILE), file).toBe(false);
      }
    }
    expect(readFileSync(join(w.dir, TOKEN_FILE)).toString().startsWith('FAKEVAULT1:')).toBe(true);
    expect(JSON.parse(readFileSync(join(w.dir, TOKEN_META_FILE), 'utf8'))).toEqual({ issuedAt: expect.any(Number), address: w.nova.address });
    for (const text of seen) for (const t of [TOKEN, RENEWED]) expect(text).not.toContain(t);
    for (const spy of log) expect(spy).not.toHaveBeenCalled();
  });

  it('with no vault, signing in is refused with one line and nothing is written; a token on disk is not used', async () => {
    w = await novaWorld();
    expect(await w.signInWith(TOKEN)).toBeNull();
    w.sync.stop();
    w.vault.on = false;
    const again = w.restart();
    expect(again.state().status).toBe('signed-out');
    expect(await again.signIn()).toBe(NO_VAULT);
    again.stop();

    const bare = await novaWorld();
    bare.vault.on = false;
    expect(await bare.signInWith(TOKEN)).toBe(NO_VAULT);
    expect(bare.opened).toEqual([]);
    expect(filesUnder(bare.dir)).toEqual([]);
    expect(bare.vault.encrypted).toEqual([]);
    await bare.cleanup();
  });

  it('a token that will not decrypt (another Windows account) is signed out, not an error', async () => {
    w = await novaWorld();
    await w.signInWith(TOKEN);
    w.sync.stop();
    const spoiled = w.restart();
    w.vault.decrypt = () => {
      throw new Error('not for this user');
    };
    expect(spoiled.state().status).toBe('signed-out');
    spoiled.stop();
  });

  it('the module logs nothing and never returns the token', () => {
    const source = readFileSync('src/runner/novasync.ts', 'utf8');
    expect(source).not.toMatch(/console\.|process\.std(out|err)/);
    expect(source).not.toMatch(/return (this\.)?token;|get token/);
  });
});

describe('the token goes only to the configured address (check 9)', () => {
  it('after the address changes, queued events are not sent to the old origin, and the new one gets no bearer until a sign-in there', async () => {
    w = await novaWorld();
    await w.signInWith(TOKEN);
    const second = await w.another();
    w.sync.report([job('j1', { stage: 'building' })], () => []);
    await w.sync.flush();
    const oldCalls = w.nova.calls.length;

    w.state.address = second.address;
    w.sync.report([job('j2', { stage: 'plan' })], () => []);
    await w.sync.flush();
    expect(w.nova.calls).toHaveLength(oldCalls);
    expect(second.calls).toEqual([]);
    expect(w.sync.state()).toMatchObject({ status: 'signed-out', signedIn: false });
    expect(w.sync.state().queued).toBeGreaterThan(0);

    expect(await w.signInWith(TOKEN2)).toBeNull();
    await w.sync.flush();
    expect(second.calls.length).toBeGreaterThan(0);
    for (const c of second.calls) expect(c.authorization).toBe(`Bearer ${TOKEN2}`);
    expect(w.nova.calls).toHaveLength(oldCalls);
    expect(w.sync.state().queued).toBe(0);
  });

  it('every request carries the bearer only to the origin of the address in force', async () => {
    w = await novaWorld();
    await w.signInWith(TOKEN);
    w.sync.report([job('j1', { stage: 'building' })], () => []);
    await w.sync.flush();
    w.state.clock += RENEW_AFTER_MS + 1;
    w.nova.answers['/api/dev-jobs/renew'] = { status: 200, body: { token: RENEWED } };
    w.sync.report([job('j1', { stage: 'review' })], () => []);
    await w.sync.flush();
    expect(w.fetched.length).toBeGreaterThan(2);
    for (const f of w.fetched) {
      expect(new URL(f.url).origin).toBe(w.nova.address);
      expect(f.authorization).toMatch(/^Bearer tok-/);
    }
  });

  it('a redirect to another host is never followed, so the bearer cannot be carried there', async () => {
    w = await novaWorld();
    await w.signInWith(TOKEN);
    const elsewhere = await w.another();
    w.nova.answers['/api/dev-jobs/events'] = { status: 307, headers: { location: `${elsewhere.address}/api/dev-jobs/events` } };
    w.sync.report([job('j1', { stage: 'building' })], () => []);
    await w.sync.flush();
    expect(elsewhere.calls).toEqual([]);
    expect(w.sync.state()).toMatchObject({ status: 'unreached', queued: 1 });
  });
});

describe('renewing (check 10)', () => {
  it('a token over a day old is renewed before its next use: the new one is stored encrypted, used, and its issue time moves, with no banner', async () => {
    w = await novaWorld();
    await w.signInWith(TOKEN);
    const issued = (): number => (JSON.parse(readFileSync(join(w.dir, TOKEN_META_FILE), 'utf8')) as { issuedAt: number }).issuedAt;
    const first = issued();

    w.nova.answers['/api/dev-jobs/renew'] = { status: 200, body: { token: RENEWED } };
    w.state.clock += RENEW_AFTER_MS + 60_000;
    w.sync.report([job('j1', { stage: 'building' })], () => []);
    await w.sync.flush();

    const renews = w.nova.of('/api/dev-jobs/renew');
    expect(renews).toHaveLength(1);
    expect(renews[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(w.nova.of('/api/dev-jobs/events')[0]?.authorization).toBe(`Bearer ${RENEWED}`);
    expect(w.vault.encrypted).toEqual([TOKEN, RENEWED]);
    expect(issued()).toBe(first + RENEW_AFTER_MS + 60_000);
    expect(filesUnder(w.dir).some((f) => f.bytes.includes(RENEWED))).toBe(false);
    expect(w.sync.state().status).toBe('ok');

    // Used again straight away: it is new, so not renewed again.
    w.sync.report([job('j1', { stage: 'review' })], () => []);
    await w.sync.flush();
    expect(w.nova.of('/api/dev-jobs/renew')).toHaveLength(1);
  });

  it('a token under a day old is not renewed', async () => {
    w = await novaWorld();
    await w.signInWith(TOKEN);
    w.state.clock += RENEW_AFTER_MS - 60_000;
    w.sync.report([job('j1', { stage: 'building' })], () => []);
    await w.sync.flush();
    expect(w.nova.of('/api/dev-jobs/renew')).toEqual([]);
    expect(w.nova.of('/api/dev-jobs/events')[0]?.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('a renew that cannot reach NOVA shows no banner and is tried again next time; one NOVA refuses is the sign-in banner', async () => {
    w = await novaWorld();
    await w.signInWith(TOKEN);
    w.state.clock += RENEW_AFTER_MS + 1000;
    w.nova.answers['/api/dev-jobs/renew'] = { status: 503 };
    w.sync.report([job('j1', { stage: 'building' })], () => []);
    await w.sync.flush();
    expect(w.nova.of('/api/dev-jobs/renew')).toHaveLength(1);
    expect(w.sync.state().status).toBe('ok');
    expect(bannerOf({ jobs: [], runs: [], activity: {}, usage: null, nova: w.sync.state(), now: 0 }).nova).toBeNull();

    w.nova.answers['/api/dev-jobs/renew'] = { status: 401 };
    w.sync.report([job('j1', { stage: 'review' })], () => []);
    await w.sync.flush();
    expect(w.nova.of('/api/dev-jobs/renew')).toHaveLength(2);
    expect(w.sync.state().status).toBe('refused');
  });
});

describe('a refused call (check 11)', () => {
  for (const status of [401, 403]) {
    it(`a ${status} keeps the events queued, sends nothing more and shows exactly one banner, however many events follow`, async () => {
      w = await novaWorld();
      await w.signInWith(TOKEN);
      w.nova.answers['/api/dev-jobs/events'] = { status };
      w.sync.report([job('j1', { stage: 'queued' })], () => []);
      await w.sync.flush();
      const calls = w.nova.calls.length;
      expect(w.sync.state()).toMatchObject({ status: 'refused', queued: 1, signedIn: false });
      expect(bannerOf({ jobs: [], runs: [], activity: {}, usage: null, nova: w.sync.state(), now: 0 }).nova).toMatchObject({ text: 'Sign in to NOVA' });

      for (const stage of stages.slice(1)) {
        w.sync.report([job('j1', { stage })], () => []);
        await w.sync.flush();
      }
      expect(w.nova.calls).toHaveLength(calls);
      const state = w.sync.state();
      expect(state).toMatchObject({ status: 'refused', queued: stages.length });
      const view = bannerOf({ jobs: [], runs: [], activity: {}, usage: null, nova: state, now: 0 });
      expect(view.nova?.text).toBe('Sign in to NOVA');
      expect(JSON.parse(readFileSync(join(w.dir, QUEUE_FILE), 'utf8')).events).toHaveLength(stages.length);
    });
  }

  it('a network failure alone shows no banner', async () => {
    w = await novaWorld();
    await w.signInWith(TOKEN);
    await w.nova.stop();
    w.sync.report([job('j1', { stage: 'building' })], () => []);
    await w.sync.flush();
    expect(w.sync.state().status).toBe('unreached');
    expect(bannerOf({ jobs: [], runs: [], activity: {}, usage: null, nova: w.sync.state(), now: 0 }).nova).toBeNull();
  });

  it('never signed in, with an address set, shows the one banner too, and queues', async () => {
    w = await novaWorld();
    w.sync.report([job('j1', { stage: 'building' })], () => []);
    await w.sync.flush();
    expect(w.nova.calls).toEqual([]);
    expect(w.sync.state()).toMatchObject({ status: 'signed-out', queued: 1 });
    expect(bannerOf({ jobs: [], runs: [], activity: {}, usage: null, nova: w.sync.state(), now: 0 }).nova).toMatchObject({ text: 'Sign in to NOVA' });
  });
});

describe('after a new sign-in (check 12)', () => {
  it('the whole queue is sent in the original order, the banner goes and the queue is empty', async () => {
    w = await novaWorld();
    await w.signInWith(TOKEN);
    w.nova.answers['/api/dev-jobs/events'] = { status: 401 };
    for (const stage of stages) w.sync.report([job('j1', { stage })], () => []);
    await w.sync.flush();
    const order = (JSON.parse(readFileSync(join(w.dir, QUEUE_FILE), 'utf8')) as { events: { id: string }[] }).events.map((e) => e.id);
    expect(order).toHaveLength(stages.length);
    expect(w.sync.state().status).toBe('refused');
    w.nova.calls.length = 0;
    delete w.nova.answers['/api/dev-jobs/events'];

    expect(await w.signInWith(TOKEN2)).toBeNull();
    await w.sync.flush();
    expect(w.nova.received?.map((e) => e.id)).toEqual(order);
    for (const c of w.nova.of('/api/dev-jobs/events')) expect(c.authorization).toBe(`Bearer ${TOKEN2}`);
    expect(w.sync.state()).toMatchObject({ status: 'ok', queued: 0, signedIn: true });
    expect(bannerOf({ jobs: [], runs: [], activity: {}, usage: null, nova: w.sync.state(), now: 0 }).nova).toBeNull();
    expect(JSON.parse(readFileSync(join(w.dir, QUEUE_FILE), 'utf8')).events).toEqual([]);
  });
});

describe('signing out (check 13)', () => {
  it('deletes the token files and the token in memory: nothing is sent afterwards, events queue and the banner offers a sign-in', async () => {
    w = await novaWorld();
    await w.signInWith(TOKEN);
    expect(existsSync(join(w.dir, TOKEN_FILE)) && existsSync(join(w.dir, TOKEN_META_FILE))).toBe(true);

    w.sync.signOut();
    expect(existsSync(join(w.dir, TOKEN_FILE))).toBe(false);
    expect(existsSync(join(w.dir, TOKEN_META_FILE))).toBe(false);
    expect(w.sync.state()).toMatchObject({ status: 'signed-out', signedIn: false });

    const calls = w.nova.calls.length;
    w.sync.report([job('j1', { stage: 'building' })], () => []);
    await w.sync.flush();
    expect(w.nova.calls).toHaveLength(calls);
    expect(w.sync.state().queued).toBe(1);
    expect(bannerOf({ jobs: [], runs: [], activity: {}, usage: null, nova: w.sync.state(), now: 0 }).nova).toMatchObject({ text: 'Sign in to NOVA' });

    // Not signed in again by a restart.
    w.sync.stop();
    const again = w.restart();
    expect(again.state().status).toBe('signed-out');
    again.stop();
  });

  it('with no address set there is no banner, signed out or not', async () => {
    w = await novaWorld({ address: null });
    w.sync.signOut();
    expect(bannerOf({ jobs: [], runs: [], activity: {}, usage: null, nova: w.sync.state(), now: 0 }).nova).toBeNull();
  });
});
