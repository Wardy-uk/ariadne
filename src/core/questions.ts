// The questions a finding puts to Nick, pure: how the app knows a job needs his approval, one question at a time.
//
// The one signal is a marked section in finding.md, `## Questions for Nick`, holding a numbered list; each item is the
// question, with the step's `Recommended:` answer on or under it. A step can't raise this by accident: a heading with
// that exact title and at least one list item under it. Any finding without it (every investigation and every ordinary
// answer today) ends as an answer exactly as before. The done-when's wording is not read: it is free text, and a
// question the step forgot to mark would be a wait with nothing to ask.
//
// Nothing here reads an answer from the file: answers come only from Nick, on the card (machine.ts's
// `FindingQuestionAnswered`), so a session can never answer its own job's questions.

import { type Job, isAnswered, isApprovedAnswer } from './job.js';

/** The section's heading in finding.md. */
export const QUESTIONS_HEADING = 'Questions for Nick';

/** More than this many items is not a list of questions to ask one at a time: the section is left alone. */
export const MAX_QUESTIONS = 30;

const QUESTION_MAX = 600;
const RECOMMENDED_MAX = 800;

/** A question as a finding.md lists it. */
export interface ParsedQuestion {
  text: string;
  recommended: string | null;
}

/** Nick's answer to one question: his own words, or the step's recommendation taken as it stood. `by` is the app's, never the window's. */
export interface FindingAnswer {
  text: string;
  taken: boolean;
  by: string;
  at: string;
}

/** One question of a job's finding, kept on the job with its answer (null while open). */
export interface FindingQuestion extends ParsedQuestion {
  answer: FindingAnswer | null;
}

/** The open question's index: the first without an answer, or -1 when every one has one. */
export function firstOpen(questions: readonly FindingQuestion[]): number {
  return questions.findIndex((q) => q.answer === null);
}

/** "2 of 5 answered". */
export function answeredLine(questions: readonly FindingQuestion[]): string {
  return `${questions.filter((q) => q.answer !== null).length} of ${questions.length} answered`;
}

/** What was decided, in order: only the answered questions. */
export function decidedOf(questions: readonly FindingQuestion[]): { question: string; answer: string; taken: boolean }[] {
  return questions.flatMap((q) => (q.answer === null ? [] : [{ question: q.text, answer: q.answer.text, taken: q.answer.taken }]));
}

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const STRICT_TITLE = /^[*_\s]*questions for nick[*_\s]*:?[*_\s]*$/i;
// For "Ask me these" on a finding written before the marked section: Nick pressed it, so a looser heading is fine.
const LENIENT_TITLE = /^[*_\s]*(?:(?:open|outstanding|remaining)\s+)?questions?(?:\s+(?:for|to)\s+(?:nick|you|the engineer|the reader))?[*_\s]*:?[*_\s]*$/i;
const NUMBERED = /^\s{0,3}\d{1,2}[.)]\s+(.*)$/;
const BULLET = /^[-*]\s+(.*)$/;
// Inline or on its own line, after any markdown: **Recommended:** yes.
const RECOMMENDED = /(?:^|\s)[*_>\s-]*(?:recommended(?:\s+answer)?|recommendation|proposed\s+answer|my\s+recommendation)[*_]*\s*:[*_]*\s*/i;

function clean(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').replace(/^[\s*_>-]+|[\s*_]+$/g, '').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** The lines under the matching heading, up to the next heading of any level. Code fences are skipped. */
function sectionOf(md: string, titleOk: RegExp): string[] | null {
  const lines = md.split(/\r?\n/);
  let fenced = false;
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (FENCE.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const h = HEADING.exec(line);
    if (!h) continue;
    if (start === -1) {
      const title = (h[2] ?? '').replace(/\s*\([^)]*\)\s*$/, '');
      if (titleOk.test(title)) {
        start = i;
      }
    } else {
      // Any later heading ends it: text under a sub-heading (notes, background) is not a question or a recommendation.
      return lines.slice(start + 1, i);
    }
  }
  return start === -1 ? null : lines.slice(start + 1);
}

/** Splits a section's lines into items: numbered ones, or else top-level bullets. Continuation lines belong to the item above. */
function itemsOf(section: string[]): string[] {
  const numbered = section.some((l) => NUMBERED.test(l));
  const starts = numbered ? NUMBERED : BULLET;
  const items: string[][] = [];
  let fenced = false;
  for (const line of section) {
    if (FENCE.test(line)) fenced = !fenced;
    const m = fenced ? null : starts.exec(line);
    if (m) items.push([m[1] ?? '']);
    else if (items.length > 0) items[items.length - 1]!.push(line);
  }
  return items.map((lines) => lines.join('\n'));
}

/**
 * The questions finding.md puts to Nick, in order: the items under its `## Questions for Nick` section, each split at its
 * `Recommended:` marker (the recommendation is null when the item has none). `lenient` also takes the headings an older
 * finding used ("Open questions", "Questions for you"): for Ask me these only, never for a step's own end. A section with
 * no item, a blank question or more than `MAX_QUESTIONS` items gives none, so the finding is an ordinary answer.
 */
export function parseQuestions(md: string, lenient = false): ParsedQuestion[] {
  const section = sectionOf(md, lenient ? LENIENT_TITLE : STRICT_TITLE);
  if (section === null) return [];
  const items = itemsOf(section);
  if (items.length === 0 || items.length > MAX_QUESTIONS) return [];
  const out: ParsedQuestion[] = [];
  for (const item of items) {
    const marker = RECOMMENDED.exec(item);
    const text = clean(marker ? item.slice(0, marker.index) : item, QUESTION_MAX);
    const recommended = marker ? clean(item.slice(marker.index + marker[0].length), RECOMMENDED_MAX) : '';
    if (text === '') return [];
    out.push({ text, recommended: recommended === '' ? null : recommended });
  }
  return out;
}

/** The questions with no answer yet, as they stand on a job. */
export function asked(parsed: readonly ParsedQuestion[]): FindingQuestion[] {
  return parsed.map((q) => ({ text: q.text, recommended: q.recommended, answer: null }));
}

/** Re-asking: a question whose text the job already answered keeps its answer, so nothing Nick decided is asked twice. */
export function carryAnswers(parsed: readonly ParsedQuestion[], before: readonly FindingQuestion[]): FindingQuestion[] {
  return parsed.map((q) => ({ text: q.text, recommended: q.recommended, answer: before.find((b) => b.text === q.text)?.answer ?? null }));
}

/**
 * Whether the job screen offers Ask me these: an answer that was never approved (ended, not cleared or closed) that has
 * an open question on it, or whose finding (`findingText`, as the job screen has it) lists questions under a heading
 * `parseQuestions` accepts leniently. D41 is the case: its questions were text at the foot of its Finding.
 */
export function askMeThese(job: Job, findingText: string | null | undefined): boolean {
  if (!isAnswered(job) || isApprovedAnswer(job) || job.closed !== null || job.cleared !== null || job.running) return false;
  if ((job.questions ?? []).some((q) => q.answer === null)) return true;
  return findingText != null && parseQuestions(findingText, true).length > 0;
}
