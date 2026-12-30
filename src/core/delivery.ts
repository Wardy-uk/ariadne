// Delivery accounting, pure: did the job deliver everything its Done-when asked for? ARIADNE used to record only that a PR
// merged. The builder now ends with `.work-loop/delivery.md`, one line per Done-when item, each met (with the file or test
// that shows it), partly met or not met (with why), and any "stopped at" or "not built" statement. The app reads it, and
// reads it as a claim: a met item whose named file isn't in the PR's diff is shown as unverified. Any item short of met
// makes the job Partial: it lands in Done as a merge but its dependants wait until Nick adds a follow-up or accepts the gap.
//
// No I/O and no clock: callers pass the report text, the changed files and the time.

import type { Job } from './job.js';

/** The handover file the builder writes. */
export const DELIVERY_FILE = 'delivery.md';

export type DeliveryStatus = 'met' | 'partly' | 'not-met';

export interface DeliveryItem {
  /** The Done-when item, as the builder wrote it. */
  text: string;
  status: DeliveryStatus;
  /** What came after the status: the file or test for a met item, why for the rest. */
  detail: string;
  /** The files or tests a met item names (paths only). */
  files: string[];
  /** Why a met item can't be trusted (names no file, or names one that isn't in the diff); null when it checks out or isn't checked. */
  unverified: string | null;
}

/** A report as parsed: the items and the "stopped at" statement (null when none or "none"). */
export interface DeliveryReport {
  items: DeliveryItem[];
  stoppedAt: string | null;
}

/** Nick's decision on a Partial job: accept the gap, or track it as a follow-up planned item. */
export interface DeliveryDecision {
  kind: 'accepted' | 'follow-up';
  by: string;
  at: string;
  /** The PR the decision is about, so the history names it. */
  prUrl: string | null;
  /** For a follow-up: the planned item that carries the rest. */
  followUp?: string;
}

/** What a job keeps of its report. Read `?? null`; a job saved before delivery accounting has none and is never Partial. */
export interface Delivery extends DeliveryReport {
  /** When the report was read (the build's or the last fix's end). */
  at: string;
  decision?: DeliveryDecision | null;
}

/** What the runner hands the machine: a report, or why the step can't end without one. */
export type DeliveryRead = { ok: DeliveryReport } | { error: string };

/** Why a build (or any step that must report) ended with no report. The step is told this on Resume. */
export function deliveryMissing(step: string): string {
  return `${step} ended without delivery.md: write the Done-when report, one line per Done-when item, as "1. <item> | met | <file or test>" (or "partly met" / "not met" with why), then Resume`;
}

const NONE = /^(none|nothing|n\/a|no|-|—)\.?$/i;
// "<item> | <status> | <detail>"; the first pipe that is followed by a status word ends the item's own text.
// After the status: the next pipe, or a colon or a dash (a builder's "not met - why"), then the detail; or nothing.
const ITEM = /^\s*(?:[-*]\s+)?(?:\d+[.)]\s+)?(.+?)\s*\|\s*(partially met|partly met|partially|partly|partial|not met|unmet|not built|met)\b\s*(?:(?:\||:|[-–—]\s)\s*(.*?))?\s*$/i;
// "Stopped at: x" or "Stopped at x" (no colon); "Not built" only with its colon, as it is also plain words.
const STOPPED = /^[\s*_>-]*(?:stopped at\b:?|not built:)[\s*_]*(.*?)[\s*_]*$/i;
const TABLE_RULE = /^[\s|:-]*$/;

function statusOf(word: string): DeliveryStatus {
  const w = word.toLowerCase();
  if (w === 'met') return 'met';
  return w === 'partly met' || w === 'partially met' || w === 'partly' || w === 'partially' || w === 'partial' ? 'partly' : 'not-met';
}

/** The paths (or test files) a detail names: words with a slash or a file extension, without line numbers or trailing punctuation. */
export function namedFiles(detail: string): string[] {
  const out: string[] = [];
  for (const raw of detail.split(/[\s,;()`'"<>[\]]+/)) {
    const word = raw.replace(/:\d+(?:-\d+)?$/, '').replace(/[.:]+$/, '');
    if (word === '' || /^[a-z]+:\/\//i.test(word)) continue;
    if (!/[/\\]/.test(word) && !/\.[a-z][a-z0-9]{1,4}$/i.test(word)) continue;
    if (!out.includes(word)) out.push(word);
  }
  return out;
}

const norm = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');

/** Whether a named path is among the changed files: the same path, or a file whose path ends with it (a bare file name). */
function inDiff(named: string, changed: readonly string[]): boolean {
  const n = norm(named);
  return changed.some((f) => norm(f) === n || norm(f).endsWith(`/${n}`));
}

/**
 * Reads delivery.md. `changed` are the files the branch changes against its base (git's word, never the builder's); with
 * them, each met item is checked: it must name a file or test, and each one named must be in the diff. Null `changed` checks
 * nothing. Returns why the report can't be used when it has no item line at all.
 */
export function parseDelivery(md: string, changed: readonly string[] | null): DeliveryRead {
  const items: DeliveryItem[] = [];
  const stopped: string[] = [];
  const unreadable: string[] = [];
  for (const line of md.split(/\r?\n/)) {
    const s = STOPPED.exec(line);
    if (s) {
      const v = (s[1] ?? '').trim();
      if (v !== '' && !NONE.test(v)) stopped.push(v);
      continue;
    }
    const m = ITEM.exec(line);
    if (!m) {
      // A line that looks like an item (it has a pipe) but names no status is never read as met: the report is held.
      if (line.includes('|') && !TABLE_RULE.test(line)) unreadable.push(line.trim());
      continue;
    }
    const status = statusOf(m[2] ?? '');
    const detail = (m[3] ?? '').trim();
    const files = status === 'met' ? namedFiles(detail) : [];
    let unverified: string | null = null;
    if (status === 'met' && changed !== null) {
      const missing = files.filter((f) => !inDiff(f, changed));
      if (files.length === 0) unverified = 'it names no file or test that shows it';
      else if (missing.length > 0) unverified = `it names ${missing.join(', ')}, not in the PR's diff`;
    }
    items.push({ text: (m[1] ?? '').trim(), status, detail, files, unverified });
  }
  if (unreadable.length > 0) {
    const shown = unreadable.slice(0, 3).map((l) => `"${l.length > 120 ? `${l.slice(0, 120)}…` : l}"`).join(', ');
    return { error: `delivery.md has a line with no status: ${shown}. Each item is "<n>. <item> | met | <file or test>" (or "partly met" / "not met" with why): fix it, then Resume` };
  }
  if (items.length === 0) {
    return { error: 'delivery.md has no Done-when line: write one per item as "1. <item> | met | <file or test>" (or "partly met" / "not met" with why), then Resume' };
  }
  return { ok: { items, stoppedAt: stopped.length > 0 ? stopped.join('; ') : null } };
}

/** The items that are not met, and the "stopped at" statement, as one line each: the card's and the follow-up's list. */
export function unmetOf(d: DeliveryReport): string[] {
  const lines = d.items.filter((i) => i.status !== 'met').map((i) => `${i.text}: ${i.status === 'partly' ? 'partly met' : 'not met'}${i.detail ? `, ${i.detail}` : ''}`);
  if (d.stoppedAt !== null) lines.push(`Stopped at: ${d.stoppedAt}`);
  return lines;
}

/** The report says the job delivered less than it was asked: an item short of met, or a "stopped at" statement. */
export function isPartial(d: DeliveryReport | null | undefined): boolean {
  return d !== null && d !== undefined && (d.items.some((i) => i.status !== 'met') || d.stoppedAt !== null);
}

/** The met items whose claim doesn't check out, one line each. Never decides anything: it is shown. */
export function unverifiedOf(d: DeliveryReport | null | undefined): string[] {
  return (d?.items ?? []).filter((i) => i.unverified !== null).map((i) => `${i.text}: ${i.unverified}`);
}

/** Nick has answered a Partial job (Add follow-up, or Accept as complete). */
export function isDecided(d: Delivery | null | undefined): boolean {
  return (d?.decision ?? null) !== null;
}

/**
 * The job is Partial and Nick hasn't decided: it waits on him, and its dependants wait on it. Only a job that can still
 * deliver (at its PR, or merged) and was not closed counts: a cancelled job is not Partial, it ended.
 */
export function partialHeld(job: Job): boolean {
  const d = job.delivery ?? null;
  if (d === null || !isPartial(d) || isDecided(d)) return false;
  if (job.closed !== null || job.cleared !== null || (job.outcome ?? null) !== null) return false;
  return job.stage === 'pr' || job.stage === 'done';
}

/** The job's report says Partial, decided or not: for the lines `ctl` and the screens show. */
export function partialOf(job: Job): Delivery | null {
  const d = job.delivery ?? null;
  return d !== null && isPartial(d) ? d : null;
}

/** "Partial: 2 of 5 Done-when items are not met" (and the stopped-at statement), the card's red line. */
export function partialLine(d: DeliveryReport): string {
  const unmet = d.items.filter((i) => i.status !== 'met').length;
  const of = `${unmet} of ${d.items.length} Done-when ${d.items.length === 1 ? 'item is' : 'items are'} not met`;
  return `Partial: ${unmet > 0 ? of : 'it stopped before the end'}`;
}

/** What Nick decided, in a line: "accepted as complete by Nick on <date>" or "follow-up D12 added by Nick". */
export function decisionLine(d: DeliveryDecision): string {
  const pr = d.prUrl ? ` (${d.prUrl})` : '';
  return d.kind === 'accepted' ? `Accepted as complete by ${d.by} at ${d.at}${pr}` : `Follow-up ${d.followUp ?? '(not named)'} added by ${d.by} at ${d.at}${pr}`;
}

/** A planned item for the rest of a Partial job: its request quotes the unmet items and the PR number, its done-when says each is met. */
export function followUpOf(from: { plannedId: string; jobId: string; prNumber: number | null }, d: DeliveryReport): { request: string; doneWhen: string } {
  const pr = from.prNumber !== null ? `, PR #${from.prNumber}` : '';
  const unmet = unmetOf(d);
  const request = [
    `Follow-up to ${from.plannedId} (job ${from.jobId}${pr}): that job delivered only part of what it was asked for. Do what it left undone:`,
    ...unmet.map((u) => `- ${u}`),
    '',
    `What ${from.plannedId} delivered is merged: build on it, do not redo it.`,
  ].join('\n');
  const left = d.items.filter((i) => i.status !== 'met').map((i) => i.text);
  const doneWhen = left.length > 0 ? `Each of these is met: ${left.join('; ')}.` : `What ${from.plannedId} stopped at is finished: ${d.stoppedAt ?? ''}`.trim();
  return { request, doneWhen };
}

/** The phrases that mark an earlier PR as having left something out (`ctl not-built`). */
export const NOT_BUILT_PHRASES = ['not built', 'Not done', 'Stopped at', 'Part 2'] as const;

/** Which of the phrases a PR body contains (case ignored, whole words); empty when none. */
export function notBuiltIn(body: string): string[] {
  return NOT_BUILT_PHRASES.filter((p) => new RegExp(`\\b${p.replace(/ /g, '\\s+')}\\b`, 'i').test(body));
}
