// Ticket triage verdicts, pure: how a triage job's one result, `verdict.md`, is read and judged.
//
// A triage is an investigation of one ND or NT ticket that ends with exactly one of six verdicts, each with a confidence
// (high or low), the evidence it rests on and the next human step. The step writes verdict.md; the app reads it here and
// either keeps it as the job's outcome or stops the job saying why. Nothing here sends anything: a draft reply or a drafted
// question is text kept on the job for a person to copy.
//
// verdict.md, header lines first (labels case-insensitive, markdown around them tolerated):
//   Verdict: close | reply | support fix | code fix | escalate | need information   (hyphens and underscores accepted)
//   Confidence: high | low
//   Cheap check: already fixed | duplicate | linked cluster | waiting on someone | none   (missing reads as none)
//   Next step: <one line: what a person does next>
//   Summary: <one line>                                                              (missing reads as the next step)
// then `## Evidence` (at least one list item) and, by verdict:
//   support fix: `## Steps` (a list), `## Check it worked`, `## Draft reply`
//   need information: `## Question` and an `Ask: <who it is for>` line
//   reply: `## Draft reply`
//   escalate: one `## <Field>` section for each of the seven Tier 3 fields (`ESCALATION_FIELDS`), each a draft or a `[...]` gap
//   close, code fix: nothing more.

import { maskSecrets } from './secrets.js';

export const VERDICTS = ['close', 'reply', 'support-fix', 'code-fix', 'escalate', 'need-information'] as const;
export type Verdict = (typeof VERDICTS)[number];

export const CONFIDENCES = ['high', 'low'] as const;
export type Confidence = (typeof CONFIDENCES)[number];

export const CHEAP_CHECKS = ['already-fixed', 'duplicate', 'linked-cluster', 'waiting', 'none'] as const;
export type CheapCheck = (typeof CHEAP_CHECKS)[number];

/** The words a person reads for each verdict. */
export const VERDICT_LABEL: Record<Verdict, string> = {
  close: 'close',
  reply: 'reply',
  'support-fix': 'support fix',
  'code-fix': 'code fix',
  escalate: 'escalate',
  'need-information': 'need information',
};

export const CHEAP_CHECK_LABEL: Record<CheapCheck, string> = {
  'already-fixed': 'already fixed',
  duplicate: 'duplicate',
  'linked-cluster': 'linked cluster',
  waiting: 'waiting on someone',
  none: 'none',
};

/** What the card says of any draft: ARIADNE sends nothing. */
export const DRAFT_NOTE = 'Draft for a person to send: ARIADNE sends nothing';

/**
 * The seven fields of Jira's Tier 3 escalation screen, in the order the t2-daily-workflow skill lists them. The ONE place the
 * ids are written. They come from that skill, not from a live Jira read: check them once against Jira's field list, and change
 * the id here if one differs. Nothing in ARIADNE writes them: they are drafted for a person to copy.
 */
export const ESCALATION_FIELDS = [
  { key: 'tldr', label: 'TL;DR', fieldId: 'customfield_13184', heading: 'tl;dr' },
  { key: 'agentSummary', label: 'Agent Summary', fieldId: 'customfield_13185', heading: 'agent summary' },
  { key: 'escalationReason', label: 'Escalation Reason', fieldId: 'customfield_13186', heading: 'escalation reason' },
  { key: 'troubleshooting', label: 'Troubleshooting Performed', fieldId: 'customfield_13212', heading: 'troubleshooting performed' },
  { key: 'environment', label: 'Issue Environment', fieldId: 'customfield_13213', heading: 'issue environment' },
  { key: 'expectedOutcome', label: 'Expected Outcome', fieldId: 'customfield_13214', heading: 'expected outcome' },
  { key: 'developmentDetails', label: 'Development Details', fieldId: 'customfield_13215', heading: 'development details' },
] as const;
export type EscalationKey = (typeof ESCALATION_FIELDS)[number]['key'];

/** An escalation's seven drafts: the text, or null for a field the step left as a gap. */
export type EscalationDraft = Record<EscalationKey, string | null>;

/** A draft with every field a gap: what an escalate verdict saved before the draft existed reads as. */
export function emptyEscalation(): EscalationDraft {
  return Object.fromEntries(ESCALATION_FIELDS.map((f) => [f.key, null])) as EscalationDraft;
}

/** The labels of the fields still to fill in, in the screen's order. */
export function escalationGaps(e: EscalationDraft): string[] {
  return ESCALATION_FIELDS.filter((f) => e[f.key] === null).map((f) => f.label);
}

/** One triage's result, as the job keeps it. */
export interface TriageVerdict {
  verdict: Verdict;
  confidence: Confidence;
  /** Which cheap check settled it, or none. */
  cheapCheck: CheapCheck;
  summary: string;
  /** What it rests on: ticket keys, files and lines, what was read. At least one. */
  evidence: string[];
  /** One line: what a person does next. */
  nextStep: string;
  /** Support fix: the steps for a person to carry out, how to check they worked, and a draft reply. */
  steps?: string[];
  check?: string;
  /** Support fix and reply: the draft reply, never sent. */
  draftReply?: string;
  /** Need information: the drafted question and who it is for, never sent. */
  question?: string;
  askWho?: string;
  /** Escalate: the Tier 3 screen's seven drafts, never written to Jira. Only on an escalate verdict. */
  escalation?: EscalationDraft;
}

export type VerdictRead = { ok: TriageVerdict } | { error: string };

const SECTION_MAX = 4000;
const LINE_MAX = 300;
const ITEM_MAX = 500;
const EVIDENCE_MAX = 30;
const STEPS_MAX = 40;

const VERDICT_WORDS = VERDICTS.map((v) => VERDICT_LABEL[v]).join(', ');

export const verdictLabel = (v: Verdict): string => VERDICT_LABEL[v];

/** True for a value that is one of the six verdicts. */
export function isVerdict(value: unknown): value is Verdict {
  return typeof value === 'string' && (VERDICTS as readonly string[]).includes(value);
}

/** The card's line: `Triage: code fix (high confidence): <next step>`. */
export function verdictLine(v: TriageVerdict): string {
  return `Triage: ${VERDICT_LABEL[v.verdict]} (${v.confidence} confidence): ${v.nextStep}`;
}

/**
 * The verdict as the text of its one Jira card (an ND comment or an NT internal note), for a person to edit and approve.
 * No square brackets anywhere: the card treats `[...]` as a gap still to fill and won't post it, so any in a field
 * (a hidden secret's `[hidden]` too) becomes parentheses. A draft reply is labelled `DRAFT_NOTE`: nothing here sends it.
 */
export function verdictComment(v: TriageVerdict): string {
  const lines: string[] = [verdictLine(v), '', `Summary: ${v.summary}`, '', 'Evidence:', ...v.evidence.map((e) => `- ${e}`), '', `Next step: ${v.nextStep}`];
  if (v.steps && v.steps.length > 0) lines.push('', 'Steps:', ...v.steps.map((s, i) => `${i + 1}. ${s}`));
  if (v.check) lines.push('', `Check it worked: ${v.check}`);
  if (v.question) lines.push('', `Question: ${v.question}`);
  if (v.askWho) lines.push('', `Ask: ${v.askWho}`);
  if (v.draftReply) lines.push('', `Draft reply (${DRAFT_NOTE}):`, v.draftReply);
  return lines.join('\n').replace(/\[/g, '(').replace(/\]/g, ')');
}

/** The notification's lead and the job's one-line outcome. */
export function verdictLead(v: TriageVerdict): string {
  return `triaged: ${VERDICT_LABEL[v.verdict]} (${v.confidence})`;
}

const flat = (s: string): string => s.replace(/\s+/g, ' ').trim();
const mask = (s: string): string => maskSecrets(s, '[hidden]').text;
const clean = (s: string, max: number): string => mask(flat(s)).slice(0, max);
/** A word read from a header line: markdown and backticks around it gone, lower case, words joined by one hyphen. */
const word = (s: string): string => s.replace(/[*_`]+/g, ' ').trim().toLowerCase().replace(/[\s_]+/g, '-');

interface Block {
  /** Its heading, lower case, without a trailing colon. */
  name: string;
  lines: string[];
}

/** The header lines and the `##` sections of the file; code fences are never read for either. */
function split(md: string): { head: string[]; sections: Block[]; all: string[] } {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const head: string[] = [];
  const sections: Block[] = [];
  const all: string[] = [];
  let current: Block | null = null;
  let fenced = false;
  for (const line of lines) {
    const fence = /^\s*(```|~~~)/.test(line);
    if (fence) fenced = !fenced;
    // A fence, or a line inside one, before the first section is never a header line; inside a section it stays in the text.
    if ((fence || fenced) && !current) continue;
    if (!fence && !fenced) {
      const h = /^(#{1,6})[ \t]+(.+?)[ \t#]*$/.exec(line);
      // A title (`# ...`) ends the section before it and starts none; `## ...` starts one; deeper headings stay in their section.
      if (h && (h[1] as string).length === 1) {
        current = null;
        continue;
      }
      if (h && (h[1] as string).length === 2) {
        current = { name: (h[2] as string).replace(/[*_`:]+/g, '').trim().toLowerCase(), lines: [] };
        sections.push(current);
        continue;
      }
      if (!h) all.push(line);
    }
    if (current) current.lines.push(line);
    else head.push(line);
  }
  return { head, sections, all };
}

/** Every value of a `Label: value` line among these lines (markdown around the label tolerated). */
function labelled(lines: string[], label: string): string[] {
  const re = new RegExp(`^[ \\t*_>-]*${label}[ \\t*_]*:[ \\t*_]*(.*?)[ \\t*_\\r]*$`, 'i');
  const out: string[] = [];
  for (const l of lines) {
    const m = re.exec(l);
    if (m) out.push((m[1] as string).replace(/^[\s*_`]+|[\s*_`]+$/g, ''));
  }
  return out;
}

/** A section's list items (`-`, `*`, `+`, `1.`, `1)`), an indented continuation line joined to its item. */
function items(lines: string[], max: number): string[] {
  const out: string[] = [];
  for (const l of lines) {
    const m = /^\s*(?:[-*+]|\d+[.)])[ \t]+(.+?)\s*$/.exec(l);
    if (m) out.push(m[1] as string);
    else if (/^\s+\S/.test(l) && out.length > 0) out[out.length - 1] += ` ${l.trim()}`;
  }
  return out.map((i) => clean(i, ITEM_MAX)).filter((i) => i !== '').slice(0, max);
}

/** A section's text: its lines trimmed at both ends, secrets hidden, cut. */
function body(lines: string[]): string {
  return mask(lines.join('\n').trim()).slice(0, SECTION_MAX).trim();
}

const sectionOf = (sections: Block[], ...names: string[]): Block | undefined => sections.find((s) => names.includes(s.name));

/**
 * Reads verdict.md. Exactly one verdict, a confidence of high or low, a next step, evidence, and whatever the verdict
 * requires; anything else is an `{ error }` naming the problem, which stops the job (Resume tells the step).
 * Every text is `maskSecrets`ed and cut before it is kept.
 */
export function parseVerdict(md: string): VerdictRead {
  const fail = (why: string): { error: string } => ({ error: `verdict.md: ${why}` });
  const { head, sections, all } = split(md);

  const verdicts = labelled(head, 'verdict');
  if (verdicts.length === 0) return fail(`no Verdict line (one of ${VERDICT_WORDS})`);
  if (verdicts.length > 1) return fail(`${verdicts.length} Verdict lines: a triage ends with exactly one verdict`);
  const raw = word(verdicts[0] as string);
  if (!isVerdict(raw)) return fail(`"${clean(verdicts[0] as string, 60)}" is not a verdict (${VERDICT_WORDS})`);
  const verdict: Verdict = raw;

  const confidences = labelled(head, 'confidence');
  if (confidences.length === 0) return fail('no Confidence line (high or low)');
  const confidence = word(confidences[0] as string);
  if (confidences.length > 1 || (confidence !== 'high' && confidence !== 'low')) {
    return fail(`Confidence must be high or low, not "${clean(confidences.join(', '), 60)}"`);
  }

  const cheap = labelled(head, 'cheap[ \\t*_]*check');
  let cheapCheck: CheapCheck = 'none';
  if (cheap.length > 0) {
    const c = word(cheap[0] as string);
    const found = c === 'waiting-on-someone' || c === 'waiting' ? 'waiting' : (CHEAP_CHECKS as readonly string[]).includes(c) ? (c as CheapCheck) : null;
    if (cheap.length > 1 || found === null) {
      return fail(`"${clean(cheap.join(', '), 60)}" is not a cheap check (already fixed, duplicate, linked cluster, waiting on someone, none)`);
    }
    cheapCheck = found;
  }

  const next = labelled(head, 'next[ \\t*_]*step')[0];
  if (!next) return fail('no Next step line (what a person does next)');
  const nextStep = clean(next, LINE_MAX);

  const evidenceSection = sectionOf(sections, 'evidence');
  if (!evidenceSection) return fail('no ## Evidence section');
  const evidence = items(evidenceSection.lines, EVIDENCE_MAX);
  if (evidence.length === 0) return fail('## Evidence has no items: list what the verdict rests on');

  const summary = clean(labelled(head, 'summary')[0] ?? '', LINE_MAX) || nextStep;
  const result: TriageVerdict = { verdict, confidence, cheapCheck, summary, evidence, nextStep };

  if (verdict === 'support-fix') {
    const steps = items(sectionOf(sections, 'steps')?.lines ?? [], STEPS_MAX);
    if (steps.length === 0) return fail('a support fix needs a ## Steps section with at least one numbered step');
    const check = body(sectionOf(sections, 'check it worked')?.lines ?? []);
    if (check === '') return fail('a support fix needs a ## Check it worked section');
    const reply = body(sectionOf(sections, 'draft reply')?.lines ?? []);
    if (reply === '') return fail('a support fix needs a ## Draft reply section');
    result.steps = steps;
    result.check = check;
    result.draftReply = reply;
  } else if (verdict === 'need-information') {
    const ask = labelled(all, 'ask')[0];
    if (!ask) return fail('need information needs an Ask: line saying who the question is for');
    const questionSection = sectionOf(sections, 'question');
    const question = body((questionSection?.lines ?? []).filter((l) => !/^[ \t*_>-]*ask[ \t*_]*:/i.test(l)));
    if (question === '') return fail('need information needs a ## Question section holding the drafted question');
    result.question = question;
    result.askWho = clean(ask, LINE_MAX);
  } else if (verdict === 'reply') {
    const reply = body(sectionOf(sections, 'draft reply')?.lines ?? []);
    if (reply === '') return fail('a reply needs a ## Draft reply section');
    result.draftReply = reply;
  } else if (verdict === 'escalate') {
    // A missing, blank or all-gap section is a gap, never an error: an incomplete draft still shows, with the gap marked.
    const draft = {} as EscalationDraft;
    for (const f of ESCALATION_FIELDS) {
      const text = body(sectionOf(sections, f.heading)?.lines ?? []);
      draft[f.key] = text === '' || /^\[[^\]]*\]$/.test(text) ? null : text;
    }
    result.escalation = draft;
  }
  return { ok: result };
}
