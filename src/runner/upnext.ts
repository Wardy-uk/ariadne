// Up next's reads: the three ND queues through twg, held in memory and re-ranked from what is held after each
// answer. Jira is read again only on Refresh, every half hour, or when nothing is left to suggest (the t2 rule).

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SignInHold } from '../core/signin.js';
import { type Candidate, type Suggestion, type UpNextPick, TIERS, type Tier, pickNext, skipUntil } from '../core/upnext.js';
import type { Store } from '../store/store.js';
import type { Exec } from './exec.js';
import { overdueNt, searchTickets } from './twg.js';

const ORDER = 'ORDER BY priority DESC, Rank ASC';
const READY = 'status in ("To Do", "TO SCOPE / TRIAGE")';

/**
 * Up next only ever suggests work for Squad BAU in Chapter C (DevOps), Nick's own included. Chapter is
 * customfield_15392; Squad is filtered by its name, as its id isn't recorded (a wrong name fails the read loudly).
 */
export const SCOPE = '"Squad" = "BAU" AND cf[15392] = "Chapter C (DevOps)"';

/** Each tier's JQL. Override any of them in `<data>/upnext.json` as `{ "queues": { "<tier>": "<jql>" } }`. */
export const DEFAULT_QUEUES: Record<Tier, string> = {
  mine: `project = ND AND ${SCOPE} AND statusCategory != Done AND assignee = currentUser() AND status not in ("To Peer Review", "Passed Testing", "To Developer Test") ${ORDER}`,
  unassigned: `project = ND AND ${SCOPE} AND statusCategory != Done AND assignee is EMPTY AND ${READY} ${ORDER}`,
  chapter: `project = ND AND ${SCOPE} AND statusCategory != Done AND assignee != currentUser() AND ${READY} ${ORDER}`,
};

/** How many tickets each tier reads: the best by priority and ND's order, never the whole queue. */
const PER_TIER = 25;

export function loadQueues(dataDir: string): Record<Tier, string> {
  const file = join(dataDir, 'upnext.json');
  if (!existsSync(file)) return DEFAULT_QUEUES;
  const queues = (JSON.parse(readFileSync(file, 'utf8')) as { queues?: Partial<Record<Tier, string>> }).queues ?? {};
  return { ...DEFAULT_QUEUES, ...queues };
}

export interface UpNextView {
  suggestion: Suggestion | null;
  /**
   * None of Nick's own is left, and this many tickets not assigned to him are waiting: Up next asks before
   * suggesting them (`allowOthers`). 0 when it isn't asking.
   */
  askOthers: number;
  /** When Jira was last read, or null before the first read. */
  readAt: string | null;
  reading: boolean;
  /** Why the last read failed, or null. */
  error: string | null;
  /**
   * The last read failed and twg, asked, said it is signed out (or isn't installed): Up next says so with the button
   * instead of twg's error. Null otherwise, and once a read gets through.
   */
  signIn: SignInHold | null;
  /**
   * Why Up next isn't reading Jira now: twg's account isn't confirmed (`accountHold`), so a read would be as someone
   * the engineer hasn't said is them. Null when it may read.
   */
  accountHold: string | null;
  /** The suggestion's Nurtur Product, once read; null if none or not read yet. */
  product: string | null;
  /** The repo that serves that product, when exactly one does: Start offers it first. */
  repoPath: string | null;
}

export interface UpNextOptions {
  exec: Exec;
  store: Store;
  dataDir: string;
  /** Tickets a job is already on: never suggested. */
  busyKeys: () => Set<string>;
  onChange: () => void;
  now?: () => Date;
  /** Reads a ticket's Nurtur Product. Read once per suggestion, only for the one shown. */
  productOf?: (key: string) => Promise<string | null>;
  /** The repos that serve a product (repos.json `products`). */
  reposFor?: (product: string) => { path: string }[];
  /** Asks twg whether it is signed in, after a read fails (Setup's probe). Without it, a failed read only shows its error. */
  signInProbe?: (tool: 'twg') => Promise<'missing' | 'signed-out' | 'ok'>;
  /**
   * Why Jira mustn't be read now (twg's account isn't confirmed on Setup), or null. While it gives a why, a refresh
   * reads nothing and the view says why; `heldOnAccount` then tells the app to refresh once it is null. Without it,
   * Up next always reads.
   */
  accountHold?: () => string | null;
}

export class UpNext {
  private candidates: Candidate[] = [];
  private readAt: string | null = null;
  private reading: Promise<void> | null = null;
  private error: string | null = null;
  private signIn: SignInHold | null = null;
  /** A refresh found the account hold on and read nothing: the app refreshes once the hold lifts. */
  private skippedOnHold = false;
  private readonly products = new Map<string, string | null>();
  private readonly productReads = new Set<string>();
  /**
   * Nick's yes to tickets not assigned to him. It lasts only while none of his own is open: the first pick that
   * finds one of his clears it, so the next time his run out Up next asks again. Held in memory, never saved.
   */
  private othersAllowed = false;
  /** The app is quitting: nothing reads Jira or the store again, and a read in flight changes nothing. */
  private stopped = false;

  constructor(private readonly opts: UpNextOptions) {}

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  /**
   * The app is quitting (before the store closes): every later call reads nothing, from the store or Jira, and tells
   * no one; a read already in flight ends without touching either.
   */
  stop(): void {
    this.stopped = true;
  }

  view(): UpNextView {
    if (this.stopped) {
      return { suggestion: null, askOthers: 0, readAt: this.readAt, reading: false, error: null, signIn: null, accountHold: null, product: null, repoPath: null };
    }
    const { suggestion, othersWaiting } = this.pick();
    const key = suggestion?.candidate.key ?? null;
    if (key !== null) this.readProduct(key);
    const product = key === null ? null : (this.products.get(key) ?? null);
    const repos = product && this.opts.reposFor ? this.opts.reposFor(product) : [];
    return {
      suggestion,
      askOthers: othersWaiting,
      readAt: this.readAt,
      reading: this.reading !== null,
      error: this.error,
      signIn: this.signIn,
      accountHold: this.opts.accountHold?.() ?? null,
      product,
      repoPath: repos.length === 1 ? (repos[0]?.path ?? null) : null,
    };
  }

  /** The product of the ticket shown, read once. Without it Nick still picks the repo himself. */
  private readProduct(key: string): void {
    const productOf = this.opts.productOf;
    if (!productOf || this.products.has(key) || this.productReads.has(key) || (this.opts.accountHold?.() ?? null) !== null) return;
    this.productReads.add(key);
    void productOf(key)
      .then((p) => this.products.set(key, p), () => this.products.set(key, null))
      .finally(() => {
        this.productReads.delete(key);
        if (!this.stopped) this.opts.onChange();
      });
  }

  private pick(): UpNextPick {
    const picked = pickNext(this.candidates, this.opts.store.dismissals(), this.opts.busyKeys(), this.now(), this.othersAllowed);
    if (picked.suggestion?.candidate.tier === 'mine') this.othersAllowed = false;
    return picked;
  }

  /** Nick said yes to tickets not assigned to him. Re-ranks what is held; Jira isn't read again. */
  allowOthers(): void {
    if (this.stopped) return;
    this.othersAllowed = true;
    this.opts.onChange();
  }

  /** Reads the queues from Jira. A read already going is shared, not repeated. Reads nothing while the account hold is on. */
  refresh(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.reading === null && (this.opts.accountHold?.() ?? null) !== null) {
      this.skippedOnHold = true;
      this.opts.onChange();
      return Promise.resolve();
    }
    this.skippedOnHold = false;
    this.reading ??= this.read().finally(() => {
      this.reading = null;
      if (!this.stopped) this.opts.onChange();
    });
    this.opts.onChange();
    return this.reading;
  }

  private async read(): Promise<void> {
    try {
      const queues = loadQueues(this.opts.dataDir);
      const found: (Candidate & { linkedNt: string[] })[] = [];
      for (const tier of TIERS) {
        const rows = await searchTickets(this.opts.exec, queues[tier], PER_TIER);
        if (this.stopped) return;
        rows.forEach((r, order) => found.push({ ...r, tier, order, overdueNt: null }));
      }
      // One read for every linked NT, not one per ticket. Without it the queue still ranks, and the card says why.
      let overdue = new Set<string>();
      let note: string | null = null;
      try {
        overdue = await overdueNt(this.opts.exec, [...new Set(found.flatMap((c) => c.linkedNt))]);
      } catch (err) {
        note = `Ranked without the linked NT check: ${err instanceof Error ? err.message : String(err)}`;
      }
      if (this.stopped) return;
      this.candidates = found.map(({ linkedNt, ...c }) => ({ ...c, overdueNt: linkedNt.find((k) => overdue.has(k)) ?? null }));
      this.readAt = this.now().toISOString();
      this.error = note;
      this.signIn = null;
      // A read that finds one of Nick's own ends the yes to others, even before the window shows it.
      this.pick();
    } catch (err) {
      if (this.stopped) return;
      this.error = err instanceof Error ? err.message : String(err);
      // twg is asked whether it is signed in, rather than its error read.
      const found = this.opts.signInProbe ? await this.opts.signInProbe('twg').catch(() => 'ok' as const) : 'ok';
      this.signIn = found === 'ok' ? null : { tool: 'twg', missing: found === 'missing' };
    }
  }

  /** Whether the last read failed on twg's sign-in: once twg is signed in again, the app reads again. */
  heldOnSignIn(): boolean {
    return this.signIn !== null;
  }

  /** Whether a refresh was skipped on the account hold: once twg's account is confirmed, the app reads again. */
  heldOnAccount(): boolean {
    return this.skippedOnHold;
  }

  /** A ticket's Nurtur Product, if it has been read. */
  productOf(key: string): string | null {
    return this.products.get(key) ?? null;
  }

  /** A ticket as last read, or null if the last read didn't find it. */
  find(key: string): Candidate | null {
    return this.candidates.find((c) => c.key === key) ?? null;
  }

  /** Hides the ticket for 24 hours. */
  skip(key: string): void {
    this.dismiss(key, 'skip');
  }

  /** Hides the ticket for good. Phase 2 also asks the team about it; phase 1 has no one to ask. */
  notMine(key: string): void {
    this.dismiss(key, 'not-mine');
  }

  private dismiss(key: string, kind: 'skip' | 'not-mine'): void {
    if (this.stopped) return;
    const now = this.now();
    this.opts.store.dismiss({ key, kind, until: kind === 'skip' ? skipUntil(now) : null }, now.toISOString());
    // Re-ranked from what is held; Jira is read again only once nothing is left. An ask isn't nothing: others are held.
    const { suggestion, othersWaiting } = this.pick();
    if (suggestion === null && othersWaiting === 0) void this.refresh();
    else this.opts.onChange();
  }
}
