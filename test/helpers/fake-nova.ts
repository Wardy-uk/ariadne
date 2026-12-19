// A fake NOVA for the sync tests: a real node:http server on 127.0.0.1 standing in for the configured address, recording
// every call (path, bearer, body), and answering as told. And a fake vault: reversible, but obviously not the plain text.

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NovaSync, type NovaVault } from '../../src/runner/novasync.js';

export interface NovaCall {
  method: string;
  path: string;
  authorization: string | undefined;
  body: { copyId?: string; events?: { id: string; kind: string; [k: string]: unknown }[] } & Record<string, unknown>;
}

export type NovaAnswer = { status: number; body?: unknown; headers?: Record<string, string> } | 'hang';

export class FakeNova {
  calls: NovaCall[] = [];
  /** How it answers: by path. Anything not set is 200. */
  answers: Record<string, NovaAnswer | (() => NovaAnswer)> = {};
  private server: Server | null = null;
  port = 0;

  get address(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** Events that arrived, in the order they arrived, across every call. */
  get received(): NovaCall['body']['events'] {
    return this.calls.filter((c) => c.path === '/api/dev-jobs/events').flatMap((c) => c.body.events ?? []);
  }

  of(path: string): NovaCall[] {
    return this.calls.filter((c) => c.path === path);
  }

  /** Starts listening, on the same port as before when it was stopped (so an address stays valid across "NOVA is down"). */
  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const path = new URL(req.url ?? '/', 'http://x').pathname;
          let body: NovaCall['body'] = {};
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as NovaCall['body'];
          } catch {
            // Not JSON: recorded as empty.
          }
          this.calls.push({ method: req.method ?? '', path, authorization: req.headers.authorization, body });
          const set = this.answers[path];
          const answer: NovaAnswer = typeof set === 'function' ? set() : (set ?? { status: 200, body: { ok: true } });
          if (answer === 'hang') return; // never answers: the caller's timeout gives up
          res.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers });
          res.end(JSON.stringify(answer.body ?? { ok: answer.status < 300 }));
        });
      });
      server.once('error', reject);
      server.listen(this.port, '127.0.0.1', () => {
        this.port = (server.address() as AddressInfo).port;
        this.server = server;
        resolve();
      });
    });
  }

  /** NOVA goes down: the port refuses connections. */
  stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server === null) return Promise.resolve();
    return new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
}

/** Reversible and not plain: a marker, then the text backwards. `encrypted` lists every text it was asked to encrypt. */
export function fakeVault(): NovaVault & { on: boolean; encrypted: string[] } {
  const vault = {
    on: true,
    encrypted: [] as string[],
    available: () => vault.on,
    encrypt: (text: string): Buffer => {
      vault.encrypted.push(text);
      return Buffer.from(`FAKEVAULT1:${[...text].reverse().join('')}`, 'utf8');
    },
    decrypt: (data: Buffer): string => {
      const s = data.toString('utf8');
      if (!s.startsWith('FAKEVAULT1:')) throw new Error('not ciphertext');
      return [...s.slice('FAKEVAULT1:'.length)].reverse().join('');
    },
  };
  return vault;
}

export interface SentCall {
  url: string;
  authorization: string | undefined;
}

export interface NovaWorldOptions {
  /** The address in force: the fake's by default, a string for another, null for none (sync off). */
  address?: string | null;
  callTimeoutMs?: number;
  signInWaitMs?: number;
  batchMax?: number;
}

/**
 * A NovaSync over a fresh data folder, a fake NOVA, a fake vault, a clock the test moves and a fake browser. `fetched` lists
 * every URL the sync asked for with the Authorization it carried. `signInWith(token)` drives a sign-in: the fake browser
 * follows the sign-in URL's return address with `?token=`, as NOVA's page would.
 */
export async function novaWorld(opts: NovaWorldOptions = {}) {
  const nova = new FakeNova();
  await nova.start();
  const dir = mkdtempSync(join(tmpdir(), 'work-loop-nova-'));
  const vault = fakeVault();
  const state = { address: opts.address === undefined ? nova.address : opts.address, clock: Date.parse('2026-12-19T10:00:00.000Z'), changes: 0 };
  const fetched: SentCall[] = [];
  const opened: string[] = [];
  const browser: { token: string | null } = { token: null };
  const make = (): NovaSync =>
    new NovaSync({
      dataDir: dir,
      address: () => state.address,
      vault,
      fetch: (url, init) => {
        fetched.push({ url, authorization: init.headers.authorization });
        return fetch(url, init);
      },
      openBrowser: (url) => {
        opened.push(url);
        if (browser.token !== null) {
          const back = new URL(url).searchParams.get('return') ?? '';
          void fetch(`${back}?token=${browser.token}`).catch(() => undefined);
        }
      },
      copyId: 'laptop-1',
      now: () => state.clock,
      onChange: () => {
        state.changes++;
      },
      ...(opts.callTimeoutMs !== undefined ? { callTimeoutMs: opts.callTimeoutMs } : {}),
      ...(opts.signInWaitMs !== undefined ? { signInWaitMs: opts.signInWaitMs } : {}),
      ...(opts.batchMax !== undefined ? { batchMax: opts.batchMax } : {}),
    });
  const sync = make();
  const others: FakeNova[] = [];
  return {
    nova,
    dir,
    vault,
    sync,
    fetched,
    opened,
    state,
    /** A second NovaSync over the same folder, as after a restart. */
    restart: make,
    /** Another fake NOVA, listening. */
    another: async (): Promise<FakeNova> => {
      const f = new FakeNova();
      await f.start();
      others.push(f);
      return f;
    },
    /** Signs in through the fake browser, which hands `token` back. */
    signInWith: async (token: string): Promise<string | null> => {
      browser.token = token;
      try {
        return await sync.signIn();
      } finally {
        browser.token = null;
      }
    },
    cleanup: async (): Promise<void> => {
      sync.stop();
      await nova.stop();
      for (const o of others) await o.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Every file under `dir` (recursively) with its bytes: for scanning a data folder for text that must not be in it. */
export function filesUnder(dir: string): { file: string; bytes: Buffer }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => {
      const file = join(e.parentPath, e.name);
      return { file, bytes: readFileSync(file) };
    });
}
