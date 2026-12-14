// Feedback to Jira, pure: what a person's form or a job's friction notes become, the settings that say where it goes,
// the guards that ask no one (secrets out, code out, a similar open item gets a comment, agents capped at 10 a day),
// and the board's words. The sending is src/runner/feedback.ts's.

import type { FrictionNote, StepName } from './job.js';
import { REMOVED, removeSecrets } from './secrets.js';
import { cutToLine } from './title.js';

/** The label every feedback item carries; the similar-item search looks only at open items with it. */
export const FEEDBACK_LABEL = 'ariadne-feedback';

/** ND's issue type for feedback, as checked with the Jira API (docs/feedback.md). feedback.json may name another. */
export const DEFAULT_ISSUE_TYPE = 'Task';

/** Agent items (creates or comments) each copy sends a day, from local midnight. People's are never capped. */
export const AGENT_DAILY_CAP = 10;

/** The settings file in the data folder. */
export const FEEDBACK_FILE = 'feedback.json';

/** An agent note is cut here, after its code is taken out. */
export const NOTE_MAX = 2000;

/** A person's text is cut here. */
export const TEXT_MAX = 8000;

export const FEEDBACK_TYPES = ['bug', 'confusing', 'idea'] as const;
export type FeedbackType = (typeof FEEDBACK_TYPES)[number];

export const FEEDBACK_TYPE_LABEL: Record<FeedbackType | 'friction', string> = {
  bug: 'Bug',
  confusing: 'Confusing',
  idea: 'Idea',
  friction: 'Friction',
};

/** The screens a person may send from: the header's views, and a job's or a project's screen. */
export const FEEDBACK_SCREENS = ['agents', 'happening', 'plans', 'setup', 'options', 'about', 'job', 'project'] as const;
export type FeedbackScreen = (typeof FEEDBACK_SCREENS)[number];

/** What the window's form sends. The version and the copy are added by the app, never taken from the window. */
export interface FeedbackInput {
  type: FeedbackType;
  text: string;
  screen: FeedbackScreen;
  jobId: string | null;
  /** The screenshot the app took when the form opened, if the person ticked it in. */
  screenshotId: string | null;
}

/** One item as it is kept until sent: a person's or an agent's (a job's friction notes). */
export interface FeedbackItem {
  source: 'person' | 'agent';
  type: FeedbackType | 'friction';
  text: string;
  version: string;
  /** The screen it was sent from; `job` for an agent's. */
  screen: string;
  jobId: string | null;
  /** The job's title, for an agent's: said in the description, never in the summary (so jobs' notes can match). */
  jobTitle: string | null;
  /** Which copy of ARIADNE sent it (the machine's name). */
  copy: string;
  /** A PNG of the window, kept in the data folder until sent; null when none. */
  screenshot: string | null;
}

export interface FeedbackSettings {
  space: string;
  /** An email or an account id, resolved by `twg user get` when an item is sent. */
  owner: string;
  issueType: string;
  /** Extra fields by name, each sent as `--field "<name>=<value>"` (ND's Task requires Work Classification). */
  fields: Record<string, string>;
}

/**
 * The settings every copy of ARIADNE carries (Nick, 14 Dec 2026), so feedback needs no file: ND, as a Task, with the one
 * field ND's Task requires, assigned to Nick. `owner` is his Jira account id (`twg user get` takes an id or an email).
 * It holds no token, key or secret: twg keeps its own login. A valid feedback.json replaces it whole. Frozen: use
 * `defaultFeedbackSettings()`, which gives a copy.
 */
export const DEFAULT_FEEDBACK_SETTINGS: Readonly<FeedbackSettings> = Object.freeze({
  space: 'ND',
  owner: '712020:f108bd7f-b362-41d7-83ca-f8c0c0bbac65',
  issueType: DEFAULT_ISSUE_TYPE,
  fields: Object.freeze({ 'Work Classification': 'General Maintenance' }),
});

/** A copy of the built-in settings, which the caller may change without touching the next one. */
export function defaultFeedbackSettings(): FeedbackSettings {
  const d = DEFAULT_FEEDBACK_SETTINGS;
  return { space: d.space, owner: d.owner, issueType: d.issueType, fields: { ...d.fields } };
}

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

/**
 * feedback.json checked: the settings, or why they can't be used. The file replaces the built-in default whole: nothing
 * is filled in from it but the issue type, and a bad file is never swapped for the default.
 */
export function parseFeedbackSettings(raw: unknown): FeedbackSettings | string {
  const keyish = keyLikeField(raw);
  if (keyish) return `${FEEDBACK_FILE} has a "${keyish}" field: it holds no keys (twg keeps its own login)`;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return `${FEEDBACK_FILE} must be an object`;
  const o = raw as { space?: unknown; owner?: unknown; issueType?: unknown; fields?: unknown };
  if (typeof o.space !== 'string' || !/^[A-Z][A-Z0-9_]{0,19}$/.test(o.space.trim())) {
    return `${FEEDBACK_FILE} needs "space": the Jira space's key, like ND`;
  }
  if (typeof o.owner !== 'string' || !o.owner.trim() || /\s/.test(o.owner.trim()) || o.owner.trim().startsWith('-')) {
    return `${FEEDBACK_FILE} needs "owner": the feedback owner's email or account id`;
  }
  if (o.issueType !== undefined && (typeof o.issueType !== 'string' || !o.issueType.trim())) return `${FEEDBACK_FILE}'s "issueType" must be text`;
  const fields: Record<string, string> = {};
  if (o.fields !== undefined) {
    if (o.fields === null || typeof o.fields !== 'object' || Array.isArray(o.fields)) return `${FEEDBACK_FILE}'s "fields" must be an object of names and values`;
    for (const [name, value] of Object.entries(o.fields)) {
      if (typeof value !== 'string' || !name.trim() || name.includes('=')) return `${FEEDBACK_FILE}'s field "${name}" must be text, and its name hold no =`;
      fields[name.trim()] = value;
    }
  }
  return {
    space: o.space.trim(),
    owner: o.owner.trim(),
    issueType: typeof o.issueType === 'string' ? o.issueType.trim() : DEFAULT_ISSUE_TYPE,
    fields,
  };
}

export const CODE_REMOVED = '[code removed]';

/**
 * An agent note with its code taken out: fenced blocks (``` or ~~~) and indented blocks (4 spaces or a tab, after a
 * blank line or at the start) become `[code removed]`; file and step names in the prose stay. Cut at `NOTE_MAX`.
 */
export function stripCode(note: string): string {
  const fenced = note.replace(/(^|\n)[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[^\n]*(?=\n|$)|$)/g, `$1${CODE_REMOVED}`);
  const lines = fenced.split(/\r?\n/);
  const out: string[] = [];
  let inBlock = false;
  for (const [i, line] of lines.entries()) {
    const indented = /^( {4}|\t)\S/.test(line);
    const afterBlank = i === 0 || (lines[i - 1] ?? '').trim() === '' || inBlock;
    // A list item's continuation is indented too: only a block after a blank line (or the start) counts as code.
    if (indented && afterBlank && !/^\s*([-*+]|\d+\.)\s/.test(line)) {
      if (!inBlock) out.push(CODE_REMOVED);
      inBlock = true;
      continue;
    }
    if (inBlock && line.trim() === '') continue;
    inBlock = false;
    out.push(line);
  }
  const text = out.join('\n').trim();
  return text.length <= NOTE_MAX ? text : `${text.slice(0, NOTE_MAX - 1)}…`;
}

/** A note that says there was nothing: `none`, in any case, spacing, markdown or with a full stop. */
export function isNone(note: string): boolean {
  return note.replace(/[*_`#>.!\s-]/g, '').toLowerCase() === 'none';
}

/** A job's notes other than `none`, each `<step>: <note>` with its code taken out; null when none is left. */
export function frictionOf(notes: FrictionNote[]): string | null {
  const kept = notes.filter((n) => n.note.trim() !== '' && !isNone(n.note)).map((n) => `${n.step}: ${stripCode(n.note)}`);
  return kept.length === 0 ? null : kept.join('\n\n');
}

/** The steps whose notes are kept, for an item's first line. */
export function frictionSteps(notes: FrictionNote[]): StepName[] {
  return [...new Set(notes.filter((n) => n.note.trim() !== '' && !isNone(n.note)).map((n) => n.step))];
}

const SUMMARY_MAX = 120;

/** The item's summary: `[Bug] <first line>`, or `[Friction] <the first note's first line>`, under 120 characters. */
export function summaryOf(item: FeedbackItem): string {
  const label = FEEDBACK_TYPE_LABEL[item.type];
  // An agent's text is `<step>: <note>`: its summary is the note's first line, so the same friction from two jobs (or
  // two steps) reads alike.
  const body = item.source === 'agent' ? item.text.replace(/^[\w-]+:\s*/, '') : item.text;
  const line = cutToLine(body, SUMMARY_MAX - label.length - 3) || 'no text';
  return `[${label}] ${line}`;
}

/** The context ARIADNE adds: type, version, screen, job, copy. */
function contextOf(item: FeedbackItem): string {
  return [
    `Type: ${FEEDBACK_TYPE_LABEL[item.type]}`,
    `From: ${item.source === 'person' ? 'a person, with the Feedback button' : "an agent's friction note"}`,
    `ARIADNE version: ${item.version}`,
    `Screen: ${item.screen}`,
    `Job: ${item.jobId ?? 'none open'}${item.jobTitle ? ` (${item.jobTitle})` : ''}`,
    `Copy: ${item.copy}`,
  ].join('\n');
}

export function removedLine(removed: number): string {
  return `ARIADNE removed ${removed} ${removed === 1 ? 'thing that looked' : 'things that looked'} like ${removed === 1 ? 'a secret' : 'secrets'}, each shown as ${REMOVED}.`;
}

/** What is sent: the summary, the description (for a new item) and the comment (for a similar one), each scanned. */
export interface FeedbackTexts {
  summary: string;
  description: string;
  comment: string;
  removed: number;
}

/**
 * The texts an item is sent as, every one scanned for secrets: a match becomes `[removed]`, and the description and
 * comment say how many were taken out (the summary is cut from the scanned text, so its matches are the text's).
 */
export function textsOf(item: FeedbackItem): FeedbackTexts {
  // The text is scanned before the summary is cut from it, so a cut never leaves half a secret no pattern knows.
  const body = removeSecrets(item.text);
  const summary = removeSecrets(summaryOf({ ...item, text: body.text }));
  const context = removeSecrets(contextOf(item));
  const removed = body.removed + context.removed + summary.removed;
  const tail = removed > 0 ? `\n\n${removedLine(removed)}` : '';
  const heading = item.source === 'person' ? 'What happened, and what was expected:' : 'Friction noted by the job\'s steps:';
  return {
    summary: summary.text,
    description: `${heading}\n${body.text}\n\n${context.text}${tail}`,
    comment: `Again, from ${item.source === 'person' ? 'a person' : `job ${item.jobId ?? '?'}`}:\n${body.text}\n\n${context.text}${tail}`,
    removed,
  };
}

/** A summary's words, for the similar-item test: lower case, no `[...]` prefix, no punctuation. */
export function summaryWords(summary: string): string[] {
  return summary
    .replace(/^\s*\[[^\]]*\]\s*/, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .filter((w) => w !== '');
}

/**
 * Two summaries say the same thing: they differ only in case, punctuation, the `[...]` prefix, or a word or two. By
 * their sets of words: the same set; or at least 3 words shared and at most 2 on each side the other lacks; or a
 * word overlap (shared over all) of 0.6 or more.
 */
export function similarSummary(a: string, b: string): boolean {
  const wa = new Set(summaryWords(a));
  const wb = new Set(summaryWords(b));
  if (wa.size === 0 || wb.size === 0) return false;
  const shared = [...wa].filter((w) => wb.has(w)).length;
  const onlyA = wa.size - shared;
  const onlyB = wb.size - shared;
  if (onlyA === 0 && onlyB === 0) return true;
  if (shared >= 3 && onlyA <= 2 && onlyB <= 2) return true;
  return shared / (shared + onlyA + onlyB) >= 0.6;
}

/** How many more agent items may go today. */
export function agentCapLeft(sentToday: number): number {
  return Math.max(0, AGENT_DAILY_CAP - sentToday);
}

/** What the board says about kept items: one line, or null when nothing is kept. */
export interface FeedbackLineInput {
  /** Items kept for a reason other than the cap, with the newest why. */
  kept: number;
  why: string | null;
  /** Agent items held by the cap until tomorrow. */
  waitingForTomorrow: number;
  sentToday: number;
}

export function feedbackLineOf(s: FeedbackLineInput): string | null {
  const parts: string[] = [];
  if (s.kept > 0) parts.push(`${s.kept} feedback ${s.kept === 1 ? 'item' : 'items'} kept: ${s.why ?? 'not sent yet'}. ARIADNE will send ${s.kept === 1 ? 'it' : 'them'} when it can`);
  if (s.waitingForTomorrow > 0) {
    parts.push(`${s.waitingForTomorrow} friction ${s.waitingForTomorrow === 1 ? 'note waits' : 'notes wait'} for tomorrow (${s.sentToday} sent today, ${AGENT_DAILY_CAP} a day at most)`);
  }
  return parts.length === 0 ? null : parts.join(' · ');
}

/** Why an item waits for tomorrow, as kept against it. */
export const WAITS_FOR_TOMORROW = `waits for tomorrow: ${AGENT_DAILY_CAP} friction notes sent today`;

/** The job screen's line for a job's friction note: its key, or why it waits. */
export function frictionLineOf(f: { key: string | null; why: string | null } | null): string | null {
  if (f === null) return null;
  if (f.key) return `Friction note: ${f.key}`;
  return `Friction note kept: ${f.why ?? 'not sent yet'}`;
}

/** The form's line once Send is pressed. */
export function sentLineOf(r: { key: string; commented: boolean } | { kept: string }): string {
  if ('kept' in r) return `Kept: ${r.kept}. ARIADNE will send it when it can`;
  return r.commented ? `Added to ${r.key} (a similar item)` : `Sent as ${r.key}`;
}

/** A person's text checked: trimmed and cut, or why it can't be sent. */
export function checkInput(input: unknown): FeedbackInput | string {
  if (input === null || typeof input !== 'object') return 'no feedback was sent';
  const o = input as Partial<Record<keyof FeedbackInput, unknown>>;
  if (typeof o.type !== 'string' || !(FEEDBACK_TYPES as readonly string[]).includes(o.type)) return 'pick a type: bug, confusing or idea';
  if (typeof o.text !== 'string' || !o.text.trim()) return 'say what happened, and what you expected';
  const screen = typeof o.screen === 'string' && (FEEDBACK_SCREENS as readonly string[]).includes(o.screen) ? (o.screen as FeedbackScreen) : 'agents';
  const jobId = typeof o.jobId === 'string' && /^[\w-]{1,64}$/.test(o.jobId) ? o.jobId : null;
  const screenshotId = typeof o.screenshotId === 'string' && /^[\w-]{1,64}$/.test(o.screenshotId) ? o.screenshotId : null;
  const text = o.text.trim();
  return { type: o.type as FeedbackType, text: text.length <= TEXT_MAX ? text : `${text.slice(0, TEXT_MAX - 1)}…`, screen, jobId, screenshotId };
}
