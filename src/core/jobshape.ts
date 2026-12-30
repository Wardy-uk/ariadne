// How a planned job's request is shaped, pure: the checks Add a job and an edit run so a job that can't fit the size rule
// is seen before it starts, not after. Nothing here reads a file or a job's state. A warning does not block (it is sent
// again confirmed); a refusal does.
//
// Why: the SAiM home build's partial deliveries had a second cause in how its jobs were written. Briefs bundled five to ten
// parts into one job and told the agent to stop at a clean part boundary if it could not fit, while the size rule made a
// many-part job impossible to fit; the agent used the permission.

import type { Job } from './job.js';
import { DEFAULT_JOB_LIMITS, breachLine } from './size.js';

/** The limits a request is held to: the review limits of `size.ts` (12 files, 450 lines for a job). */
export const SHAPE_LIMITS: { files: number; lines: number } = { files: DEFAULT_JOB_LIMITS.files ?? 12, lines: DEFAULT_JOB_LIMITS.lines ?? 450 };

const WORD_NUMBER = '(?:\\d+|one|two|three|four|five|six|seven|eight|nine|ten|[ivx]{1,4})';
/** "Part 1", "Part two", "part IV": a named part (not "part of"). */
const PART_MARK = new RegExp(`\\bparts?\\s+(${WORD_NUMBER})\\b`, 'gi');
/** A numbered list item at the start of a line: "1. ", "2) ", "(3) ". */
const NUMBERED_ITEM = /^\s*\(?\d{1,2}[.)]\s+\S/gm;
/** The verbs a deliverable starts with, for "build X, add Y and write Z". */
const DELIVERABLE_VERB = /^(?:also\s+|then\s+)?(add|build|create|write|implement|make|change|update|remove|refactor|migrate|show|fix|replace|rename|extend|document|wire|expose|support)\b/i;

/** How many parts a request names, and how: 0 or 1 is a single job. */
export function partsOf(request: string): { count: number; how: string } {
  const marks = new Set<string>();
  for (const m of request.matchAll(PART_MARK)) marks.add((m[1] ?? '').toLowerCase());
  const numbered = (request.match(NUMBERED_ITEM) ?? []).length;
  if (marks.size >= 2) return { count: marks.size, how: `it names ${marks.size} parts` };
  if (numbered >= 2) return { count: numbered, how: `it lists ${numbered} numbered parts` };
  // Several separate deliverables joined by "and" (or commas): a sentence of three or more verb-led clauses.
  let most = 0;
  for (const sentence of request.split(/(?<=[.!?])\s+|\n+/)) {
    const clauses = sentence.split(/\s*(?:;|,\s*(?:and\s+)?|\s+and\s+)\s*/).filter((c) => DELIVERABLE_VERB.test(c.trim()));
    most = Math.max(most, clauses.length);
  }
  if (most >= 3) return { count: most, how: `it joins ${most} separate deliverables with "and"` };
  return { count: Math.max(marks.size, 1), how: '' };
}

const FILE_PATH = /[\w@./\\-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|css|sql|yml|yaml|html)\b/g;

/** Whether a request asks for more than the size rule allows: more files named than its limit, or a stated count past it. */
export function sizeAsk(request: string): string | null {
  const files = new Set((request.match(FILE_PATH) ?? []).map((f) => f.toLowerCase()));
  if (files.size > SHAPE_LIMITS.files) return `it names ${files.size} files (the size rule allows ${SHAPE_LIMITS.files})`;
  for (const m of request.matchAll(/\b(\d[\d,]*)\s+(files|lines)\b/gi)) {
    const n = Number((m[1] ?? '').replace(/,/g, ''));
    const kind = (m[2] ?? '').toLowerCase() as 'files' | 'lines';
    if (n > SHAPE_LIMITS[kind]) return `it asks for about ${n} ${kind} (the size rule allows ${SHAPE_LIMITS[kind]})`;
  }
  return null;
}

/** The warning for a request likely to end Partial, with the offer to split it; null for a single part within the size rule. */
export function splitWarning(request: string): string | null {
  const parts = partsOf(request);
  const size = sizeAsk(request);
  const why = [parts.how, size].filter((w): w is string => Boolean(w) && w !== '');
  if (why.length === 0) return null;
  return (
    `Warning: ${why.join(', and ')}. A job like this is unlikely to fit the size rule (${SHAPE_LIMITS.files} files, ${SHAPE_LIMITS.lines} lines): ` +
    'the likely outcome is a Partial delivery, with the rest left undone. ' +
    (parts.count >= 2 ? `Better: split it into ${parts.count} jobs, one per part, each depending on the one before. ` : 'Better: split it into one job per part, each depending on the one before. ') +
    'Send it again with "confirmed": true to add it as one job anyway.'
  );
}

const ESCAPE_HATCH = [
  /\bstop\s+(?:at|on|after)\s+(?:(?:a|the|any)\s+)?(?:clean\s+)?(?:part\s+)?boundar(?:y|ies)\b/i,
  /\bif\s+(?:it|you|the\s+(?:agent|job|work))\s+(?:can\s?not|can't|cannot|could\s+not|couldn't|does\s+not|doesn't|do\s+not|don't|will\s+not|won't|would\s+not|wouldn't)\s+fit\b[^.\n]{0,40}\bstop\b/i,
];
/** Where the remainder goes: a follow-up job, or the rest going to some named job or item. */
const NAMES_REMAINDER = /\bfollow[- ]?ups?\b|\b(?:remainder|rest|remaining\s+(?:parts?|work|items?))\b[^.\n]{0,60}\b(?:goes|go|moves?|becomes?|belongs|is\s+added|are\s+added|is\s+handled|are\s+handled)\b[^.\n]{0,60}\b(?:job|item|[A-Z]{1,2}\d+)\b/gi;
/** A negation: "no follow-up", "do not make a follow-up", "the rest does not go to a job". */
const NEGATION = /\b(?:no|not|never|without|nor|nothing)\b|n't\b/i;

/** Curly quotes read as straight ones, as a pasted brief has them. */
function plain(request: string): string {
  return request.replace(/[‘’]/g, "'");
}

/** Whether a request carries the escape-hatch wording. */
export function hasEscapeHatch(request: string): boolean {
  const text = plain(request);
  return ESCAPE_HATCH.some((re) => re.test(text));
}

/** Whether the request sends the remainder somewhere: a mention of a follow-up counts only when its own clause doesn't negate it. */
function namesRemainder(request: string): boolean {
  const text = plain(request);
  for (const m of text.matchAll(NAMES_REMAINDER)) {
    const before = text.slice(0, m.index);
    const clause = before.slice(Math.max(before.lastIndexOf('.'), before.lastIndexOf(';'), before.lastIndexOf(','), before.lastIndexOf(':'), before.lastIndexOf('\n')) + 1);
    if (!NEGATION.test(clause + m[0])) return true;
  }
  return false;
}

/**
 * The refusal for the escape-hatch wording ("stop at a clean part boundary", "if it cannot fit, stop") when the same request
 * names no follow-up for the remainder; null when it has none of that wording or names where the remainder goes.
 */
export function escapeHatchRefusal(request: string): string | null {
  if (!hasEscapeHatch(request) || namesRemainder(request)) return null;
  return (
    'The request lets the agent stop at a part boundary if it cannot fit, but names no follow-up job for the remainder: that leaves a silent gap. ' +
    'Name where the rest goes (a follow-up job), or split the job into one job per part, each depending on the one before. ' +
    'An agent that does stop for size ends with the Done-when report (.work-loop/delivery.md), so the remainder becomes a Partial job and a follow-up.'
  );
}

/** A line the brief adds when the request allows stopping for size: what the agent ends with. */
export const STOP_FOR_SIZE_LINE =
  'If you stop for size, still end with the Done-when report (.work-loop/delivery.md): each unmet item is listed, so the remainder becomes a Partial job and a follow-up, never a silent gap.';

/**
 * "Over the size rule at review: 14 files (limit 12)": the measure the job was carried on past at the build or fix, which is
 * the size it reached review at. Null for a job that never went over (a job past a limit stops at its card before review).
 */
export function oversizeLine(job: Pick<Job, 'sizeOverrides'>): string | null {
  const measured = (job.sizeOverrides ?? []).filter((o) => (o.after === 'build' || o.after === 'fix') && o.breaches.length > 0);
  const last = measured[measured.length - 1];
  if (!last) return null;
  return `Over the size rule at review: ${last.breaches.map((b) => breachLine(b)).join('; ')}`;
}
