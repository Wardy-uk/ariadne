// Where ARIADNE reports, and the reporter that does it: on every change (debounced) and every minute, the report goes
// to each destination in `<data>/destinations.json`; from those with `actions`, queued phone actions are collected
// (every few seconds while something waits on Nick, else every minute), applied, and their results posted back.
//
// SAiM's reads (docs/engine.md "SAiM reads ARIADNE"): from the same destinations with `actions` on, every 5 s, NEURO's
// pending reads are collected (a tool NAME and arguments), run by the `reads` option (runner/saimreads.ts) and posted back.
//
// The laptop only ever calls out: nothing here listens. A destination is an adapter by `kind` (`neuro` now; NOVA is
// meant to come as a second kind with its own adapter, reusing the reporter, its timers and its status). Nothing that
// goes wrong here reaches the runner: every failure becomes the destination's status ("NEURO: not reached") and the
// next round tries again.
//
// The key is never in a file. destinations.json names a Credential Manager entry; a file holding anything key-like is
// refused. The key is read when first needed (and again after a 401 or 403), held in memory, and sent only as the
// X-NEURO-ARIADNE-TOKEN header.

import { type FSWatcher, existsSync, readFileSync, watch } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { ActionResult } from '../app/phone.js';
import { type Copy, type Report, ID_RULE, LIMITS, checkReport, fit, scrub } from '../app/report.js';
import { type ReadCredential, isCredentialTarget } from './credentials.js';

export const DESTINATIONS_FILE = 'destinations.json';
export const NEURO_TOKEN_HEADER = 'X-NEURO-ARIADNE-TOKEN';
export const KEYS_BELONG = 'keys belong in Credential Manager, never in destinations.json: name the entry in "credential"';

/** The kinds of destination ARIADNE knows. */
export const DESTINATION_KINDS = ['neuro'] as const;
export type DestinationKind = (typeof DESTINATION_KINDS)[number];

export interface DestinationSetting {
  kind: DestinationKind;
  /** What the status bar calls it: "NEURO". */
  name: string;
  /** Its base address, http(s). */
  url: string;
  /** The Credential Manager entry (a generic credential's target name) holding its key. */
  credential: string;
  /** Collect and apply the phone's actions from it. */
  actions: boolean;
}

export interface DestinationsSettings {
  copy: Copy;
  destinations: DestinationSetting[];
}

/** No file (reporting off), the settings, or why the file is refused. */
export type DestinationsRead = DestinationsSettings | { error: string } | null;

/** How a destination is doing, for the status bar: reached, not reached with why, or not tried yet (null). */
export interface DestinationStatus {
  name: string;
  kind: DestinationKind | 'settings';
  reached: boolean | null;
  why: string | null;
  /** When it last got through, or null. */
  lastOkAt: string | null;
  /** The Credential Manager entry its key is read from (a destination's; missing for the settings file). */
  credential?: string;
  /** The last try found no key under `credential`: the Setup screen says so until one is found (`reportingLines`). */
  noKey?: boolean;
}

// A field named like a key, anywhere in the file: refused, so a key can't sit there.
const KEY_LIKE = /token|secret|password|passwd|^pass$|^key$|api[_-]?key|private[_-]?key/i;

function keyLikeField(v: unknown): string | null {
  if (Array.isArray(v)) {
    for (const x of v) {
      const found = keyLikeField(x);
      if (found) return found;
    }
    return null;
  }
  if (v === null || typeof v !== 'object') return null;
  for (const [k, x] of Object.entries(v)) {
    if (KEY_LIKE.test(k)) return k;
    const found = keyLikeField(x);
    if (found) return found;
  }
  return null;
}

/** The copy's id from the machine's name, kept to N1's id rule: stable while the name is. */
export function copyIdOf(host: string): string {
  const id = host
    .trim()
    .toLowerCase()
    .replace(/[^\w.:-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return ID_RULE.test(id) ? id : 'laptop';
}

const isHttp = (url: string): boolean => {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
};

/** Checks the file's text. Never throws. */
export function parseDestinations(text: string, host: string): DestinationsSettings | { error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { error: `${DESTINATIONS_FILE} isn't JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  const keyish = keyLikeField(raw);
  if (keyish) return { error: `${DESTINATIONS_FILE} has a "${keyish}" field: ${KEYS_BELONG}` };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { error: `${DESTINATIONS_FILE} must be an object` };
  const o = raw as { copy?: unknown; destinations?: unknown };
  const c = (o.copy ?? {}) as { id?: unknown; name?: unknown };
  if (typeof c !== 'object' || c === null) return { error: 'copy must be an object' };
  const id = c.id === undefined ? copyIdOf(host) : c.id;
  if (typeof id !== 'string' || !ID_RULE.test(id)) return { error: `copy.id must be 1 to 64 letters, digits, _ . : or -` };
  const name = c.name === undefined ? host : c.name;
  if (typeof name !== 'string' || !name.trim()) return { error: 'copy.name must be text' };
  if (!Array.isArray(o.destinations)) return { error: 'destinations must be a list' };
  const destinations: DestinationSetting[] = [];
  for (const [i, d] of o.destinations.entries()) {
    const at = `destinations[${i}]`;
    if (d === null || typeof d !== 'object') return { error: `${at} must be an object` };
    const x = d as Record<string, unknown>;
    if (!(DESTINATION_KINDS as readonly unknown[]).includes(x.kind)) return { error: `${at}.kind must be one of ${DESTINATION_KINDS.join(', ')}` };
    if (typeof x.name !== 'string' || !x.name.trim()) return { error: `${at}.name must be text` };
    if (typeof x.url !== 'string' || !isHttp(x.url)) return { error: `${at}.url must be an http(s) address` };
    if (typeof x.credential !== 'string' || !isCredentialTarget(x.credential)) return { error: `${at}.credential must name a Credential Manager entry` };
    if (x.actions !== undefined && typeof x.actions !== 'boolean') return { error: `${at}.actions must be true or false` };
    if (destinations.some((e) => e.name === (x.name as string).trim())) return { error: `two destinations are called ${x.name}` };
    destinations.push({ kind: x.kind as DestinationKind, name: (x.name as string).trim(), url: x.url, credential: x.credential, actions: x.actions === true });
  }
  return { copy: { id, name: name.trim().slice(0, LIMITS.short) }, destinations };
}

/** `<data>/destinations.json`: null with no file (nothing reported, nothing shown). Never throws. */
export function readDestinations(dataDir: string, host = hostname()): DestinationsRead {
  const file = join(dataDir, DESTINATIONS_FILE);
  if (!existsSync(file)) return null;
  try {
    return parseDestinations(readFileSync(file, 'utf8'), host);
  } catch (err) {
    return { error: `couldn't read ${DESTINATIONS_FILE}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Calls `onChange` whenever destinations.json in the data folder is written, made, deleted or replaced (the folder is
 * watched, as `watchRepos` does, so an editor's rename-over save counts). Stops quietly if the watch fails. Returns a
 * function that closes the watch.
 */
export function watchDestinations(dataDir: string, onChange: () => void): () => void {
  const isOurs = (name: string): boolean => (process.platform === 'win32' ? name.toLowerCase() : name) === DESTINATIONS_FILE;
  let closed = false;
  let watcher: FSWatcher;
  try {
    watcher = watch(dataDir, { persistent: true }, (_event, filename) => {
      if (!closed && filename !== null && isOurs(String(filename))) onChange();
    });
  } catch {
    return () => {};
  }
  const close = (): void => {
    if (closed) return;
    closed = true;
    watcher.close();
  };
  watcher.on('error', close);
  return close;
}

// ── adapters ──

/** A destination that couldn't be reached or refused the call: the message is the why, for the status bar. */
export class Unreached extends Error {}

/** No key under the destination's Credential Manager entry (yet): read again at the next round, never cached. */
export class NoKey extends Unreached {}

/** The destination has no reads route (a NEURO too old for them): asked again only once a minute. */
export class NoReads extends Unreached {}

/** How long a Credential Manager read may take before the round gives up on it (and the next round reads again). */
export const CREDENTIAL_TIMEOUT_MS = 20_000;

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** The global timers, looked up at each call, so a test's fake timers apply. */
export const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{
  status: number;
  text(): Promise<string>;
}>;

export interface AdapterDeps {
  fetch: Fetch;
  readCredential: ReadCredential;
  timers: Timers;
  timeoutMs: number;
  copyId: string;
  /** How long a Credential Manager read may take. Default: CREDENTIAL_TIMEOUT_MS. */
  credentialTimeoutMs?: number;
}

/** What the reporter asks of a destination. Each call throws `Unreached` when it can't get through. */
export interface Adapter {
  report(report: Report): Promise<void>;
  collect(): Promise<unknown[]>;
  /** Posts an action's result: `gone` when the destination won't take it now or ever (already has it, no such action). */
  result(id: number, r: ActionResult): Promise<'posted' | 'gone'>;
  /** SAiM's reads: the pending ones, each handed over once; `catalogue` goes with it only when the destination has none. */
  collectReads?(catalogue: unknown[] | null): Promise<{ reads: unknown[]; needCatalogue: boolean }>;
  /** Posts a read's answer: `gone` when the destination won't take it (expired, already answered). */
  postRead?(id: string, answer: ReadReply): Promise<'posted' | 'gone'>;
}

/** What goes back for one read: ok, and the text (already masked and cut). */
export interface ReadReply {
  ok: boolean;
  text: string;
}

export type AdapterFactory = (dest: DestinationSetting, deps: AdapterDeps) => Adapter;

/** NEURO (N1): its ARIADNE routes, with ARIADNE's own login. */
export const neuroAdapter: AdapterFactory = (dest, deps) => {
  let token: string | undefined;
  const base = dest.url.replace(/\/+$/, '');

  // Only a key found is kept: none found is asked again on every call, so a key added later is picked up at the next
  // round with no change to destinations.json. A read that never answers is given up on, so it can't stall the rounds.
  const key = async (): Promise<string> => {
    if (token !== undefined) return token;
    let read: string | null;
    let timer: unknown = null;
    try {
      read = await Promise.race([
        deps.readCredential(dest.credential),
        new Promise<never>((_, reject) => {
          timer = deps.timers.setTimeout(
            () => reject(new Error(`no answer in ${Math.round((deps.credentialTimeoutMs ?? CREDENTIAL_TIMEOUT_MS) / 1000)} s`)),
            deps.credentialTimeoutMs ?? CREDENTIAL_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (err) {
      throw new Unreached(`couldn't read Credential Manager: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      deps.timers.clearTimeout(timer);
    }
    if (read === null || read === '') throw new NoKey(`no key in Credential Manager under ${dest.credential}`);
    token = read;
    return read;
  };

  const call = async (path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> | null }> => {
    const headers = { 'content-type': 'application/json', [NEURO_TOKEN_HEADER]: await key() };
    const ctrl = new AbortController();
    let timer: unknown = null;
    const timeout = new Promise<never>((_, reject) => {
      timer = deps.timers.setTimeout(() => {
        ctrl.abort();
        reject(new Unreached(`no answer in ${Math.round(deps.timeoutMs / 1000)} s`));
      }, deps.timeoutMs);
    });
    const go = async (): Promise<{ status: number; text: string }> => {
      const res = await deps.fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
      return { status: res.status, text: await res.text() };
    };
    let got: { status: number; text: string };
    try {
      got = await Promise.race([go(), timeout]);
    } catch (err) {
      if (err instanceof Unreached) throw err;
      throw new Unreached(`couldn't connect (${scrub(err instanceof Error ? err.message : String(err)).slice(0, 120)})`);
    } finally {
      deps.timers.clearTimeout(timer);
    }
    let json: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(got.text);
      json = parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
      json = null;
    }
    if (got.status === 401 || got.status === 403) {
      token = undefined;
      throw new Unreached(`${dest.name} said ${got.status}: the key in Credential Manager (${dest.credential}) isn't the one ${dest.name} expects`);
    }
    if (got.status === 503) throw new Unreached(`${dest.name} said 503: its ARIADNE login isn't set up`);
    return { status: got.status, json };
  };

  const said = (json: Record<string, unknown> | null): string => (typeof json?.error === 'string' ? `: ${fit(json.error, 200)}` : '');

  return {
    async report(report) {
      const r = await call('/api/agents/ariadne/report', report);
      if (r.status < 200 || r.status > 299) throw new Unreached(`${dest.name} said ${r.status} to the report${said(r.json)}`);
    },
    async collect() {
      const r = await call('/api/agents/ariadne/actions/collect', { copyId: deps.copyId });
      if (r.status < 200 || r.status > 299) throw new Unreached(`${dest.name} said ${r.status} to collect${said(r.json)}`);
      return Array.isArray(r.json?.actions) ? r.json.actions : [];
    },
    async collectReads(catalogue) {
      const r = await call('/api/agents/ariadne/reads/collect', catalogue === null ? { copyId: deps.copyId } : { copyId: deps.copyId, catalogue });
      if (r.status === 404) throw new NoReads(`${dest.name} has no reads route: it is too old for SAiM's reads`);
      if (r.status < 200 || r.status > 299) throw new Unreached(`${dest.name} said ${r.status} to a reads collect${said(r.json)}`);
      return { reads: Array.isArray(r.json?.reads) ? r.json.reads : [], needCatalogue: r.json?.needCatalogue === true };
    },
    async postRead(id, answer) {
      const r = await call(`/api/agents/ariadne/reads/${encodeURIComponent(id)}/result`, { copyId: deps.copyId, ok: answer.ok, text: answer.text });
      if (r.status >= 200 && r.status <= 299) return 'posted';
      // Expired, unknown or already answered: sending it again would never land, so it is dropped (no loop).
      if (r.status === 400 || r.status === 404 || r.status === 409) return 'gone';
      throw new Unreached(`${dest.name} said ${r.status} to a read's result${said(r.json)}`);
    },
    async result(id, outcome) {
      const r = await call(`/api/agents/ariadne/actions/${id}/result`, { copyId: deps.copyId, result: outcome.result, reason: outcome.reason });
      if (r.status >= 200 && r.status <= 299) return 'posted';
      // Already has its result, or no such action: sending it again would never land.
      if (r.status === 400 || r.status === 404 || r.status === 409) return 'gone';
      throw new Unreached(`${dest.name} said ${r.status} to a result${said(r.json)}`);
    },
  };
};

export const ADAPTERS: Record<DestinationKind, AdapterFactory> = { neuro: neuroAdapter };

// ── the reporter ──

export interface ReporterOptions {
  /** The settings, read again on `reload()` (main.ts: `readDestinations`). */
  settings: () => DestinationsRead;
  /** The report for this copy, built fresh each time (`reportOf`). */
  report: (copy: Copy) => Report;
  /** Whether anything waits on Nick: collect every few seconds while it does. */
  waiting: () => boolean;
  /** Applies one collected action through the window's own path (`applyAction`). */
  apply: (action: unknown) => Promise<ActionResult>;
  fetch: Fetch;
  readCredential: ReadCredential;
  /** Called whenever a destination's status changes, so the window redraws. */
  onStatus?: () => void;
  now?: () => Date;
  timers?: Timers;
  adapters?: Partial<Record<DestinationKind, AdapterFactory>>;
  debounceMs?: number;
  reportEveryMs?: number;
  collectWaitingMs?: number;
  collectIdleMs?: number;
  timeoutMs?: number;
  /** SAiM's reads (main.ts): the read tools to offer NEURO, and one read run by name. Without it no read is ever collected. */
  reads?: { catalogue: () => unknown[]; run: (tool: unknown, args: unknown) => Promise<ReadReply> };
  readsEveryMs?: number;
}

export const REPORT_DEBOUNCE_MS = 1000;
export const REPORT_EVERY_MS = 60_000;
export const COLLECT_WAITING_MS = 5000;
export const COLLECT_IDLE_MS = 60_000;
export const CALL_TIMEOUT_MS = 10_000;
export const READS_EVERY_MS = 5000;
/** How often a destination with no reads route is asked again. */
export const READS_IDLE_MS = 60_000;
/** How long an answer NEURO hasn't taken is kept to post again (NEURO forgets a read after a minute). */
const READ_KEEP_MS = 2 * 60_000;

interface Live {
  setting: DestinationSetting;
  adapter: Adapter;
  status: DestinationStatus;
  /** Results not posted yet: sent again on the next round, until they land. */
  unposted: Map<number, ActionResult>;
  /** What this destination's actions came to, by its own ids (each destination numbers its actions from 1). */
  applied: Map<number, ActionResult>;
  /** Send the read catalogue with the next reads collect: at first, and whenever the destination says it holds none. */
  sendCatalogue: boolean;
  /** The reads already run (by the destination's id), so one handed over twice is never run twice. */
  readsRun: Set<string>;
  /** Answers not posted yet, with when they were made. */
  readsUnposted: Map<string, { answer: ReadReply; at: number }>;
}

/** How many applied actions are remembered, so one handed over twice is never applied twice. */
const APPLIED_KEPT = 500;

export class Reporter {
  private copy: Copy | null = null;
  private live: Live[] = [];
  private settingsError: string | null = null;
  private debounce: unknown = null;
  private reportTimer: unknown = null;
  private collectTimer: unknown = null;
  private readTimer: unknown = null;
  private reading = false;
  private collectDueAt = 0;
  private reporting = false;
  private reportAgain = false;
  private collecting = false;
  private started = false;
  private stopped = false;
  private readonly timers: Timers;

  constructor(private readonly opts: ReporterOptions) {
    this.timers = opts.timers ?? realTimers;
  }

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  /** Reads the settings and starts the rounds: a report at once, then each minute; collecting where set. */
  start(): void {
    if (this.stopped) return;
    this.started = true;
    this.reload();
  }

  /** Reads destinations.json again (main.ts calls it when the file changes). */
  reload(): void {
    if (this.stopped) return;
    let read: DestinationsRead;
    try {
      read = this.opts.settings();
    } catch (err) {
      read = { error: err instanceof Error ? err.message : String(err) };
    }
    // A destination keeps its status, unposted results and applied ids across a reload only at the same address.
    const before = new Map(this.live.map((l) => [`${l.setting.name} ${l.setting.url}`, l]));
    if (read === null || 'error' in read) {
      this.copy = null;
      this.live = [];
      this.settingsError = read === null ? null : read.error;
    } else {
      this.copy = read.copy;
      this.settingsError = null;
      const deps = (): AdapterDeps => ({
        fetch: this.opts.fetch,
        readCredential: this.opts.readCredential,
        timers: this.timers,
        timeoutMs: this.opts.timeoutMs ?? CALL_TIMEOUT_MS,
        copyId: read.copy.id,
      });
      this.live = read.destinations.map((setting) => {
        const old = before.get(`${setting.name} ${setting.url}`);
        const factory = this.opts.adapters?.[setting.kind] ?? ADAPTERS[setting.kind];
        return {
          setting,
          adapter: factory(setting, deps()),
          status: { ...(old?.status ?? { name: setting.name, kind: setting.kind, reached: null, why: null, lastOkAt: null }), credential: setting.credential },
          unposted: old?.unposted ?? new Map(),
          applied: old?.applied ?? new Map(),
          sendCatalogue: old?.sendCatalogue ?? true,
          readsRun: old?.readsRun ?? new Set(),
          readsUnposted: old?.readsUnposted ?? new Map(),
        };
      });
    }
    this.tellStatus();
    if (!this.started) return;
    this.clear('reportTimer');
    this.clear('collectTimer');
    this.clear('readTimer');
    if (this.live.length === 0) return;
    this.changed();
    this.scheduleCollect(0);
    this.scheduleReads(0);
  }

  /** ARIADNE's state changed: report within the debounce, and collect soon if something now waits on Nick. Never throws. */
  changed(): void {
    try {
      if (!this.started || this.stopped || this.live.length === 0) return;
      if (this.debounce === null) {
        this.debounce = this.timers.setTimeout(() => {
          this.debounce = null;
          void this.reportNow();
        }, this.opts.debounceMs ?? REPORT_DEBOUNCE_MS);
      }
      const soon = this.opts.collectWaitingMs ?? COLLECT_WAITING_MS;
      if (this.live.some((l) => l.setting.actions) && this.safeWaiting() && this.collectDueAt - this.now().getTime() > soon) {
        this.scheduleCollect(soon);
      }
    } catch {
      // The reporter never takes the runner down with it.
    }
  }

  /** Each destination's status, and the settings file's when it is refused. Empty with no file. */
  status(): DestinationStatus[] {
    const own = this.live.map((l) => ({ ...l.status }));
    if (this.settingsError !== null) {
      own.push({ name: DESTINATIONS_FILE, kind: 'settings', reached: false, why: this.settingsError, lastOkAt: null });
    }
    return own;
  }

  stop(): void {
    this.stopped = true;
    this.clear('debounce');
    this.clear('reportTimer');
    this.clear('collectTimer');
    this.clear('readTimer');
  }

  private clear(which: 'debounce' | 'reportTimer' | 'collectTimer' | 'readTimer'): void {
    if (this[which] !== null) this.timers.clearTimeout(this[which]);
    this[which] = null;
  }

  private safeWaiting(): boolean {
    try {
      return this.opts.waiting();
    } catch {
      return false;
    }
  }

  /** Records how the last try went. `err`: why it didn't get through (a NoKey says the Setup screen's line), or null. */
  private mark(live: Live, err: unknown): void {
    const s = live.status;
    const why = err === null ? null : typeof err === 'string' ? err : err instanceof Error ? err.message : String(err);
    const noKey = err instanceof NoKey;
    const next: DestinationStatus =
      why === null
        ? { ...s, reached: true, why: null, lastOkAt: this.now().toISOString(), noKey: false }
        : { ...s, reached: false, why: why.slice(0, LIMITS.reason), noKey };
    const news = next.reached !== s.reached || next.why !== s.why || next.noKey !== s.noKey;
    live.status = next;
    if (news) this.tellStatus();
  }

  private tellStatus(): void {
    try {
      this.opts.onStatus?.();
    } catch {
      // A redraw that fails is the window's problem, never the reporter's.
    }
  }

  /** Sends the report to every destination now, then again in a minute. One round at a time. */
  async reportNow(): Promise<void> {
    if (this.stopped || this.copy === null) return;
    if (this.reporting) {
      this.reportAgain = true;
      return;
    }
    this.reporting = true;
    this.clear('reportTimer');
    try {
      let report: Report | null = null;
      let why: string | null = null;
      try {
        report = this.opts.report(this.copy);
        const refused = checkReport(report);
        if (refused !== null) why = `the report broke NEURO's rules, so it wasn't sent: ${refused}`;
      } catch (err) {
        why = `couldn't make the report: ${err instanceof Error ? err.message : String(err)}`;
      }
      const targets = this.live;
      await Promise.all(
        targets.map(async (live) => {
          if (why !== null || report === null) return this.mark(live, why);
          try {
            await live.adapter.report(report);
            this.mark(live, null);
          } catch (err) {
            this.mark(live, err);
          }
        }),
      );
    } finally {
      this.reporting = false;
      if (!this.stopped && this.live.length > 0) {
        this.reportTimer = this.timers.setTimeout(() => {
          this.reportTimer = null;
          void this.reportNow();
        }, this.opts.reportEveryMs ?? REPORT_EVERY_MS);
      }
      if (this.reportAgain) {
        this.reportAgain = false;
        void this.reportNow();
      }
    }
  }

  private scheduleCollect(ms: number): void {
    this.clear('collectTimer');
    if (this.stopped || !this.live.some((l) => l.setting.actions)) return;
    this.collectDueAt = this.now().getTime() + ms;
    this.collectTimer = this.timers.setTimeout(() => {
      this.collectTimer = null;
      void this.collectNow();
    }, ms);
  }

  /** One collect round: results left unposted first, then the queued actions, each applied once and answered. */
  async collectNow(): Promise<void> {
    if (this.stopped || this.collecting) return;
    this.collecting = true;
    try {
      for (const live of this.live.filter((l) => l.setting.actions)) {
        try {
          await this.postUnposted(live);
          const actions = await live.adapter.collect();
          this.mark(live, null);
          for (const action of actions) {
            const id = (action as { id?: unknown } | null)?.id;
            if (typeof id !== 'number' || !Number.isInteger(id) || id < 1) continue;
            let outcome = live.applied.get(id);
            if (outcome === undefined) {
              outcome = await this.safeApply(action);
              live.applied.set(id, outcome);
              if (live.applied.size > APPLIED_KEPT) live.applied.delete(live.applied.keys().next().value as number);
            }
            live.unposted.set(id, outcome);
          }
          await this.postUnposted(live);
        } catch (err) {
          this.mark(live, err);
        }
      }
    } finally {
      this.collecting = false;
      if (!this.stopped) {
        this.scheduleCollect(this.safeWaiting() ? (this.opts.collectWaitingMs ?? COLLECT_WAITING_MS) : (this.opts.collectIdleMs ?? COLLECT_IDLE_MS));
      }
    }
  }

  private scheduleReads(ms: number): void {
    this.clear('readTimer');
    if (this.stopped || !this.opts.reads || !this.live.some((l) => l.setting.actions && l.adapter.collectReads)) return;
    this.readTimer = this.timers.setTimeout(() => {
      this.readTimer = null;
      void this.readsNow();
    }, ms);
  }

  /**
   * One round of SAiM's reads, from each destination with actions on: its unposted answers first, then its pending reads
   * (the catalogue sent along when it holds none), each run once and answered. A failure here is never the destination's
   * status (the report and collect rounds say whether it is reached) and never reaches the runner: the next round tries again.
   */
  async readsNow(): Promise<void> {
    const reads = this.opts.reads;
    if (this.stopped || this.reading || !reads) return;
    this.reading = true;
    let next = this.opts.readsEveryMs ?? READS_EVERY_MS;
    try {
      for (const live of this.live.filter((l) => l.setting.actions && l.adapter.collectReads && l.adapter.postRead)) {
        try {
          await this.postReads(live);
          const got = await live.adapter.collectReads!(live.sendCatalogue ? reads.catalogue() : null);
          live.sendCatalogue = got.needCatalogue;
          const fresh = got.reads.flatMap((r) => {
            const { id, tool, args } = (r !== null && typeof r === 'object' ? r : {}) as { id?: unknown; tool?: unknown; args?: unknown };
            if (typeof id !== 'string' || !/^[\w.:-]{1,80}$/.test(id) || live.readsRun.has(id)) return [];
            live.readsRun.add(id); // before the next one of the batch: the same id twice is run once
            return [{ id, tool, args }];
          });
          while (live.readsRun.size > APPLIED_KEPT) live.readsRun.delete(live.readsRun.values().next().value as string);
          await Promise.all(
            fresh.map(async (r) => {
              const answer = await reads.run(r.tool, r.args).catch((err: unknown) => ({ ok: false, text: `error: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300) }));
              live.readsUnposted.set(r.id, { answer, at: this.now().getTime() });
            }),
          );
          await this.postReads(live);
        } catch (err) {
          if (err instanceof NoReads) next = Math.max(next, READS_IDLE_MS);
        }
      }
    } finally {
      this.reading = false;
      this.scheduleReads(next);
    }
  }

  /** Posts each read answer not yet taken; a refused one (expired, answered) is dropped, one not reached stays for the next round. */
  private async postReads(live: Live): Promise<void> {
    for (const [id, held] of [...live.readsUnposted]) {
      if (this.now().getTime() - held.at > READ_KEEP_MS) live.readsUnposted.delete(id);
      else {
        await live.adapter.postRead!(id, held.answer);
        live.readsUnposted.delete(id);
      }
    }
  }

  private async safeApply(action: unknown): Promise<ActionResult> {
    try {
      return await this.opts.apply(action);
    } catch (err) {
      return { result: 'refused', reason: fit(`couldn't apply it: ${err instanceof Error ? err.message : String(err)}`, LIMITS.reason) };
    }
  }

  /** Posts each result not yet posted; one that can't be reached stays for the next round (and the error goes up). */
  private async postUnposted(live: Live): Promise<void> {
    for (const [id, outcome] of [...live.unposted]) {
      await live.adapter.result(id, outcome);
      live.unposted.delete(id);
    }
  }
}
