// Reporting to NOVA (C5): each job's stage changes, questions and finished runs' usage go to NOVA's /api/dev-jobs, signed
// in as the engineer. src/core/novasync.ts decides what is an event; this is the I/O, with node built-ins only.
//
// - Events are queued on disk first (<data>/nova-queue.json, a temporary file and a rename), then sent oldest first. NOVA
//   down, slow or refusing never stops ARIADNE: the queue keeps, and is sent in order when NOVA answers again.
// - Sign-in is the browser's: a loopback listener on 127.0.0.1 (a random port, for that one sign-in only) takes the one
//   token NOVA hands back. The token is kept only as the vault's ciphertext (Electron's safeStorage in the app):
//   <data>/nova-token.bin holds nothing else, <data>/nova-token.json only the issue time and the address it is for. With
//   no vault there is no token kept: never a plain fallback. The token is held in memory inside this class, no method
//   returns it, it is sent only to the configured address, and nothing here logs anything.
// - A 401 or 403 keeps the queue, sends nothing more and shows the sign-in banner; a new sign-in sends the queue in order.
// - With no address set, sync is off: nothing is queued, nothing is sent, no file is written.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Job } from '../core/job.js';
import {
  type AgentView,
  BATCH_MAX,
  CALL_TIMEOUT_MS,
  EVENTS_PATH,
  type NovaEvent,
  type NovaQueue,
  type NovaState,
  RENEW_AFTER_MS,
  RENEW_PATH,
  SIGN_IN_WAIT_MS,
  TOKEN_PARAM,
  ack,
  emptyQueue,
  enqueue,
  eventsOf,
  isLoopbackReturn,
  isTokenShaped,
  nextBatch,
  parseQueue,
  sameOrigin,
  signInUrl,
} from '../core/novasync.js';
import { maskSecrets } from '../core/secrets.js';
import type { Interval } from '../core/time.js';
import type { StepRun } from '../store/store.js';
import type { RepoSource } from './ports.js';
import { guardrailsOf, repoKey } from './repos.js';

export const QUEUE_FILE = 'nova-queue.json';
export const TOKEN_FILE = 'nova-token.bin';
export const TOKEN_META_FILE = 'nova-token.json';

/** Where the token's ciphertext comes from: Electron's safeStorage in the app. `available()` false means no token is ever kept. */
export interface NovaVault {
  available(): boolean;
  encrypt(text: string): Buffer;
  decrypt(data: Buffer): string;
}

/** `fetch`, narrowed to what a call to NOVA uses. A redirect is an error, so the bearer can never follow one elsewhere. */
export type NovaFetch = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; redirect: 'error'; signal: AbortSignal },
) => Promise<{ status: number; text(): Promise<string> }>;

export interface NovaPorts {
  dataDir: string;
  /** The configured address (settings.json's, read fresh each time), or null: sync is off. */
  address: () => string | null;
  vault: NovaVault;
  fetch: NovaFetch;
  /** Opens the browser on the sign-in URL (the app: `shell.openExternal`). Only ever given a URL on the configured address. */
  openBrowser: (url: string) => void | Promise<void>;
  /** This copy's id, as NEURO's reporter has it. */
  copyId: string;
  now?: () => number;
  /** Told whenever the state (the queue, the sign-in, reaching NOVA) changes: the app redraws. */
  onChange?: () => void;
  callTimeoutMs?: number;
  signInWaitMs?: number;
  batchMax?: number;
}

interface TokenMeta {
  issuedAt: number;
  address: string;
}

export const NO_VAULT = "Windows can't encrypt the NOVA sign-in here: sync stays off.";

/** `agentOf(job)`, or null when it throws: a failure to tell must never queue a run, nor stop the report. */
function agentViewOf(agentOf: (job: Job) => AgentView | null, job: Job): AgentView | null {
  try {
    return agentOf(job);
  } catch {
    return null;
  }
}

/**
 * The agent view the app gives `report` (AG1). A job is on a work repo only when it has a repo, repos.json lists it, and
 * its entry keeps the trunk protected, which is the business/personal switch (a missing field counts as business). A job
 * with no repo, on a repo repos.json doesn't list (removed since, or never added: not known to be work, and for privacy
 * unknown means not sent), or on a personal one, is `work: false`: its runs are never queued. A repos.json that doesn't
 * read gives null.
 */
export function agentViewFor(job: Job, repos: Pick<RepoSource, 'list' | 'config'>, intervalsFor: (jobId: string) => Interval[]): AgentView | null {
  let work = false;
  if (typeof job.repoPath === 'string' && job.repoPath !== '') {
    try {
      const key = repoKey(job.repoPath);
      const listed = repos.list().some((r) => repoKey(r.path) === key);
      work = listed && guardrailsOf(repos.config(job.repoPath)).protectTrunk;
    } catch {
      return null;
    }
  }
  return { work, intervals: work ? intervalsFor(job.id) : [] };
}

type CallResult = { kind: 'ok'; json: unknown } | { kind: 'refused' } | { kind: 'failed'; why: string };

export class NovaSync {
  private q: NovaQueue | null = null;
  private token: string | null = null;
  private meta: TokenMeta | null = null;
  private tokenLoaded = false;
  private refused = false;
  /** Why the last call didn't get through (a network failure or a NOVA error), null when it did. */
  private unreached: string | null = null;
  private busy = false;
  private pending: Promise<void> = Promise.resolve();
  private stopped = false;
  private listener: { close(why: string): void } | null = null;

  constructor(private readonly ports: NovaPorts) {}

  private now(): number {
    return (this.ports.now ?? Date.now)();
  }

  private changed(): void {
    if (!this.stopped) this.ports.onChange?.();
  }

  private path(name: string): string {
    return join(this.ports.dataDir, name);
  }

  /** Writes a file through a temporary one and a rename. */
  private write(name: string, data: string | Buffer): void {
    mkdirSync(this.ports.dataDir, { recursive: true });
    const tmp = this.path(`.${name}.${randomBytes(4).toString('hex')}.tmp`);
    try {
      writeFileSync(tmp, data, { mode: 0o600 });
      renameSync(tmp, this.path(name));
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  // ---- the queue

  private queue(): NovaQueue {
    if (this.q !== null) return this.q;
    let text: string | null = null;
    try {
      text = readFileSync(this.path(QUEUE_FILE), 'utf8');
    } catch {
      // No file: nothing queued yet.
    }
    const parsed = text === null ? emptyQueue() : parseQueue(text);
    if (parsed === null) {
      // A file that isn't a queue is put aside, never written over: nothing it holds is lost.
      try {
        renameSync(this.path(QUEUE_FILE), this.path(`nova-queue.unreadable-${this.now()}.json`));
      } catch {
        // Leave it where it is.
      }
    }
    this.q = parsed ?? emptyQueue();
    return this.q;
  }

  private saveQueue(): void {
    this.write(QUEUE_FILE, `${JSON.stringify(this.queue())}\n`);
  }

  /**
   * The jobs as they stand now: queues what is new since the last report (stage, question, a finished run's usage, and,
   * with `agentOf`, one agent-run event per ended run), saves it, and tries to send. Returns at once; sending is not
   * waited for. With no address nothing is queued or written. `agentOf` gives a job's T1 intervals and whether it is on a
   * work repo, or null when that can't be told now; without it no agent event is made.
   */
  report(jobs: Job[], runsOf: (jobId: string) => StepRun[], agentOf?: (job: Job) => AgentView | null): void {
    if (this.stopped) return;
    const address = this.ports.address();
    if (address === null) return;
    try {
      const q = this.queue();
      // A queue for another address starts the new one's board afresh; what is still waiting to send is kept.
      const switched = q.address !== address;
      const reported = switched ? {} : { ...q.reported };
      const at = new Date(this.now()).toISOString();
      const fresh: NovaEvent[] = [];
      let touched = switched;
      for (const job of jobs) {
        const agent = agentOf === undefined || job.cleared !== null ? undefined : agentViewOf(agentOf, job);
        const { events, next } = eventsOf(job, job.cleared === null ? runsOf(job.id) : [], reported[job.id], at, agent);
        if (next !== null && next !== reported[job.id]) {
          reported[job.id] = next;
          touched = true;
        }
        fresh.push(...events);
      }
      if (touched || fresh.length > 0) {
        this.q = { ...enqueue(q, fresh), address, reported };
        this.saveQueue();
        this.changed();
      }
    } catch (err) {
      this.unreached = this.scrub(err instanceof Error ? err.message : String(err));
      this.changed();
    }
    void this.flush();
  }

  // ---- the token

  /** The token and its meta, read from the vault's ciphertext once. Null with no vault, no file, or one that won't decrypt. */
  private load(): void {
    if (this.tokenLoaded) return;
    this.tokenLoaded = true;
    if (!this.ports.vault.available()) return;
    try {
      const meta = JSON.parse(readFileSync(this.path(TOKEN_META_FILE), 'utf8')) as Partial<TokenMeta>;
      if (typeof meta.issuedAt !== 'number' || typeof meta.address !== 'string') return;
      const token = this.ports.vault.decrypt(readFileSync(this.path(TOKEN_FILE)));
      if (!isTokenShaped(token)) return;
      this.token = token;
      this.meta = { issuedAt: meta.issuedAt, address: meta.address };
    } catch {
      // No sign-in kept, or one this account can't decrypt: signed out.
    }
  }

  /** The token, only for the address it was issued for. Never leaves this class. */
  private tokenFor(address: string): string | null {
    this.load();
    return this.token !== null && this.meta !== null && sameOrigin(this.meta.address, address) ? this.token : null;
  }

  /** Keeps `token` (encrypted) for `address`, now. Throws when there is no vault or a file can't be written. */
  private keep(address: string, token: string): void {
    if (!this.ports.vault.available()) throw new Error(NO_VAULT);
    const meta: TokenMeta = { issuedAt: this.now(), address };
    this.write(TOKEN_FILE, this.ports.vault.encrypt(token));
    this.write(TOKEN_META_FILE, `${JSON.stringify(meta)}\n`);
    this.token = token;
    this.meta = meta;
    this.tokenLoaded = true;
  }

  /** A one-line reason with the token, and anything that looks like a secret, taken out. */
  private scrub(text: string): string {
    let out = text;
    if (this.token !== null) out = out.split(this.token).join('[hidden]');
    out = maskSecrets(out, '[hidden]').text.replace(/\s+/g, ' ').trim();
    return out.length > 200 ? `${out.slice(0, 199)}…` : out;
  }

  // ---- sending

  /** Where sync stands: never the token. */
  state(): NovaState {
    const address = this.ports.address();
    const queued = this.q === null && address !== null ? this.queue().events.length : (this.q?.events.length ?? 0);
    if (address === null) return { status: 'off', why: null, queued, signedIn: false };
    if (this.tokenFor(address) === null) return { status: 'signed-out', why: null, queued, signedIn: false };
    if (this.refused) return { status: 'refused', why: 'NOVA refused the sign-in', queued, signedIn: false };
    if (this.unreached !== null) return { status: 'unreached', why: this.unreached, queued, signedIn: true };
    return { status: 'ok', why: null, queued, signedIn: true };
  }

  /** Sends what is queued, oldest first. One at a time; a call while one runs joins it. Never rejects. */
  flush(): Promise<void> {
    if (this.busy) return this.pending;
    this.busy = true;
    this.pending = this.run();
    return this.pending;
  }

  private async run(): Promise<void> {
    try {
      const address = this.ports.address();
      if (address === null || this.stopped) return;
      const token = this.tokenFor(address);
      if (token === null || this.refused) return;
      // Over a day old: renewed before it is used again. A renew that can't reach NOVA is tried again next time.
      if (this.meta !== null && this.now() - this.meta.issuedAt >= RENEW_AFTER_MS && !(await this.renew(address, token))) return;
      for (;;) {
        const used = this.token;
        if (used === null || this.stopped || this.ports.address() !== address) return;
        const batch = nextBatch(this.queue(), this.ports.batchMax ?? BATCH_MAX);
        if (batch.length === 0) return;
        const r = await this.call(address, EVENTS_PATH, used, { copyId: this.ports.copyId, events: batch });
        if (r.kind === 'refused') {
          this.refuse(used);
          return;
        }
        if (r.kind === 'failed') {
          this.unreached = r.why;
          this.changed();
          return;
        }
        // NOVA has these: take them off the front (events queued meanwhile are behind them), then carry on.
        this.q = ack(this.queue(), batch.length);
        this.saveQueue();
        this.unreached = null;
        this.changed();
      }
    } catch (err) {
      this.unreached = this.scrub(err instanceof Error ? err.message : String(err));
      this.changed();
    } finally {
      this.busy = false;
    }
  }

  /** Marks `used` refused, unless a newer sign-in has replaced it meanwhile. */
  private refuse(used: string): void {
    if (this.token !== used) return;
    this.refused = true;
    this.changed();
  }

  /** Renews the token. False only when NOVA refused it (the banner shows); a failed call carries on with the old one. */
  private async renew(address: string, token: string): Promise<boolean> {
    const r = await this.call(address, RENEW_PATH, token, { copyId: this.ports.copyId });
    if (r.kind === 'refused') {
      this.refuse(token);
      return false;
    }
    if (r.kind === 'ok' && this.token === token && this.ports.address() === address) {
      const next = (r.json as { token?: unknown } | null)?.token;
      if (typeof next === 'string' && isTokenShaped(next)) this.keep(address, next);
    }
    return true;
  }

  /** One POST to `address` + `path` with the bearer. The URL is checked to be on the address's origin before anything is sent. */
  private async call(address: string, path: string, token: string, body: unknown): Promise<CallResult> {
    const url = `${new URL(address).origin}${path}`;
    if (!sameOrigin(url, address)) return { kind: 'failed', why: 'not the configured NOVA address' };
    try {
      const res = await this.ports.fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(this.ports.callTimeoutMs ?? CALL_TIMEOUT_MS),
      });
      const text = await res.text().catch(() => '');
      if (res.status === 401 || res.status === 403) return { kind: 'refused' };
      if (res.status < 200 || res.status > 299) return { kind: 'failed', why: `NOVA answered ${res.status}` };
      try {
        return { kind: 'ok', json: JSON.parse(text) as unknown };
      } catch {
        return { kind: 'ok', json: null };
      }
    } catch (err) {
      return { kind: 'failed', why: this.whyOf(err) };
    }
  }

  private whyOf(err: unknown): string {
    const name = err instanceof Error ? err.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') return `NOVA took longer than ${Math.round((this.ports.callTimeoutMs ?? CALL_TIMEOUT_MS) / 1000)} s to answer`;
    const code = err instanceof Error ? (err.cause as { code?: unknown } | undefined)?.code : undefined;
    return typeof code === 'string' && /^[A-Z_]+$/.test(code) ? `couldn't reach NOVA (${code})` : "couldn't reach NOVA";
  }

  // ---- signing in and out

  /**
   * Opens the browser on NOVA's sign-in and waits (up to `signInWaitMs`) for the one token to come back to a loopback
   * listener, then keeps it encrypted and sends the queue. Returns null once signed in, or a one-line why not.
   */
  async signIn(): Promise<string | null> {
    if (this.stopped) return 'ARIADNE is closing.';
    const address = this.ports.address();
    if (address === null) return 'Set the NOVA address first.';
    if (!this.ports.vault.available()) return NO_VAULT;
    this.listener?.close('A newer sign-in replaced this one.');
    const got = await this.listen(address);
    if ('why' in got) return got.why;
    if (this.stopped) return 'ARIADNE is closing.';
    // Only the configured address ever gets the token: if it changed during the sign-in, this one is dropped.
    if (this.ports.address() !== address) return 'The NOVA address changed during the sign-in: sign in again.';
    try {
      this.keep(address, got.token);
    } catch (err) {
      return this.scrub(err instanceof Error ? err.message : String(err));
    }
    this.refused = false;
    this.unreached = null;
    this.changed();
    void this.flush();
    return null;
  }

  /** Listens on 127.0.0.1 (random port) for the token, opening the browser once it is. Closed on the token, a timeout, an error or `stop()`. */
  private listen(address: string): Promise<{ token: string } | { why: string }> {
    return new Promise((resolve) => {
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (result: { token: string } | { why: string }): void => {
        if (finished) return;
        finished = true;
        if (timer !== null) clearTimeout(timer);
        if (this.listener === handle) this.listener = null;
        server.close();
        server.closeAllConnections();
        resolve(result);
      };
      const handle = { close: (why: string): void => finish({ why }) };
      const server = createServer((req, res) => {
        const reply = (status: number, text: string): void => {
          res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
          res.end(text);
        };
        if (finished) return reply(410, 'This NOVA sign-in is finished.');
        const port = (server.address() as AddressInfo | null)?.port ?? 0;
        let url: URL;
        try {
          url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
        } catch {
          return reply(400, 'Bad request.');
        }
        const token = url.searchParams.get(TOKEN_PARAM);
        // Only a GET to the loopback itself (never another Host: a web page can't rebind its way in) with a token on `/` signs in.
        if (req.method !== 'GET' || req.headers.host !== `127.0.0.1:${port}` || url.pathname !== '/' || token === null || !isTokenShaped(token)) {
          return reply(400, 'ARIADNE is waiting for the NOVA sign-in: nothing was signed in.');
        }
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
        res.end('Signed in to ARIADNE: you can close this tab.', () => finish({ token }));
      });
      this.listener = handle;
      server.on('error', () => finish({ why: "Couldn't listen for the NOVA sign-in on this computer." }));
      server.listen(0, '127.0.0.1', () => {
        const port = (server.address() as AddressInfo).port;
        const url = signInUrl(address, port);
        if (!isLoopbackReturn(`http://127.0.0.1:${port}/`) || !sameOrigin(url, address)) return finish({ why: "Couldn't make the NOVA sign-in address." });
        timer = setTimeout(() => finish({ why: "The NOVA sign-in wasn't finished in time: click Sign in to NOVA to try again." }), this.ports.signInWaitMs ?? SIGN_IN_WAIT_MS);
        timer.unref();
        Promise.resolve()
          .then(() => this.ports.openBrowser(url))
          .catch(() => finish({ why: "Couldn't open the browser for the NOVA sign-in." }));
      });
    });
  }

  /** Signs out: the token is deleted (both files, and the one in memory). The queue is kept, and waits for the next sign-in. */
  signOut(): void {
    rmSync(this.path(TOKEN_FILE), { force: true });
    rmSync(this.path(TOKEN_META_FILE), { force: true });
    this.token = null;
    this.meta = null;
    this.tokenLoaded = true;
    this.refused = false;
    this.unreached = null;
    this.changed();
  }

  /** Quit: no sign-in waits, nothing more is queued or sent. */
  stop(): void {
    this.stopped = true;
    this.listener?.close('ARIADNE is closing.');
  }
}
