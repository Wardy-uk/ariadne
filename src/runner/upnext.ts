// Up next's reads: the three ND queues through twg, held in memory and re-ranked from what is held after each
// answer. Jira is read again only on Refresh, every half hour, or when nothing is left to suggest (the t2 rule).

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Candidate, type Suggestion, TIERS, type Tier, pickNext, skipUntil } from '../core/upnext.js';
import type { Store } from '../store/store.js';
import type { Exec } from './exec.js';
import { overdueNt, searchTickets } from './twg.js';

const ORDER = 'ORDER BY priority DESC, Rank ASC';
const READY = 'status in ("To Do", "TO SCOPE / TRIAGE")';

/** Each tier's JQL. Override any of them in `<data>/upnext.json` as `{ "queues": { "<tier>": "<jql>" } }`. */
export const DEFAULT_QUEUES: Record<Tier, string> = {
  mine: `project = ND AND statusCategory != Done AND assignee = currentUser() AND status not in ("To Peer Review", "Passed Testing", "To Developer Test") ${ORDER}`,
  unassigned: `project = ND AND statusCategory != Done AND assignee is EMPTY AND ${READY} ${ORDER}`,
  chapter: `project = ND AND statusCategory != Done AND assignee != currentUser() AND cf[15392] = "Chapter C (DevOps)" AND ${READY} ${ORDER}`,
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
  /** When Jira was last read, or null before the first read. */
  readAt: string | null;
  reading: boolean;
  /** Why the last read failed, or null. */
  error: string | null;
}

export interface UpNextOptions {
  exec: Exec;
  store: Store;
  dataDir: string;
  /** Tickets a job is already on: never suggested. */
  busyKeys: () => Set<string>;
  onChange: () => void;
  now?: () => Date;
}

export class UpNext {
  private candidates: Candidate[] = [];
  private readAt: string | null = null;
  private reading: Promise<void> | null = null;
  private error: string | null = null;

  constructor(private readonly opts: UpNextOptions) {}

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  view(): UpNextView {
    return { suggestion: this.pick(), readAt: this.readAt, reading: this.reading !== null, error: this.error };
  }

  private pick(): Suggestion | null {
    return pickNext(this.candidates, this.opts.store.dismissals(), this.opts.busyKeys(), this.now());
  }

  /** Reads the queues from Jira. A read already going is shared, not repeated. */
  refresh(): Promise<void> {
    this.reading ??= this.read().finally(() => {
      this.reading = null;
      this.opts.onChange();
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
      this.candidates = found.map(({ linkedNt, ...c }) => ({ ...c, overdueNt: linkedNt.find((k) => overdue.has(k)) ?? null }));
      this.readAt = this.now().toISOString();
      this.error = note;
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
    }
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
    const now = this.now();
    this.opts.store.dismiss({ key, kind, until: kind === 'skip' ? skipUntil(now) : null }, now.toISOString());
    // Re-ranked from what is held; Jira is read again only once nothing is left.
    if (this.pick() === null) void this.refresh();
    else this.opts.onChange();
  }
}
