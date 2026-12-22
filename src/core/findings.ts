// The reviewer's findings.md as the findings card shows it, pure. The card lists each open finding (its number, title and
// the first line of its Why), counts the cleared ones without listing them, and gives each open finding's whole text on
// a click. The text is shown as text, never run. A findings.md that doesn't read as findings is shown whole instead:
// never nothing.

/** The most of findings.md the wait keeps (a finding carries a whole test file). Cut, and says so. */
export const FINDINGS_TEXT_MAX = 30000;

/** A Why line is cut to this many characters. */
export const WHY_MAX = 160;

export interface FindingView {
  number: number;
  title: string;
  /** The first line of its Why, cut to one line; empty when the finding has none. */
  why: string;
  /** The whole finding, from its heading to the next, as findings.md has it. */
  text: string;
}

export interface FindingsView {
  /** The open findings, in file order. Empty only when `parsed` is false. */
  open: FindingView[];
  /** How many findings are marked cleared. They are counted, never listed. */
  cleared: number;
  /** False when findings.md has no open finding to list: show `raw`. */
  parsed: boolean;
  /** The file's text (cut at `FINDINGS_TEXT_MAX`). */
  raw: string;
}

/** findings.md as the wait keeps it: cut at `FINDINGS_TEXT_MAX`, saying so. */
export function cutFindings(text: string): string {
  if (text.length <= FINDINGS_TEXT_MAX) return text;
  return `${text.slice(0, FINDINGS_TEXT_MAX)}\n\n[cut: findings.md is longer than ${FINDINGS_TEXT_MAX} characters]`;
}

const HEADING = /^#{2,3}\s+(\d+)\.\s+(.+?)\s*\((open|cleared)\)\s*$/i;
const WHY = /^[\s*_>-]*why[\s*_]*:[\s*_]*(.*?)[\s*_]*$/i;
// The reviewer's closing lines, which follow the last finding but aren't part of it.
const TRAILER = /^[\s*_>-]*(tests|open findings)[\s*_]*:/i;

function oneLineWhy(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= WHY_MAX ? line : `${line.slice(0, WHY_MAX - 1).trimEnd()}…`;
}

/** The first line of a finding's Why: the line after `Why:` when that line holds nothing. Fenced code is skipped. */
function whyOf(lines: string[]): string {
  let fenced = false;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const m = WHY.exec(line);
    if (!m) continue;
    if (m[1]) return oneLineWhy(m[1]);
    const next = lines.slice(i + 1).find((l) => l.trim() !== '');
    return next === undefined ? '' : oneLineWhy(next);
  }
  return '';
}

/**
 * Reads findings.md (or the copy a wait kept) for the card. Headings are `## 1. <what is wrong> (open|cleared)`, as the
 * method's review and recheck write them; a heading inside a fenced block is code, not a finding. Null when there is no
 * text at all; a text with no open finding to list comes back unparsed, with the whole text in `raw`.
 */
export function findingsViewOf(text: string | null | undefined): FindingsView | null {
  if (text === undefined || text === null || text.trim() === '') return null;
  const lines = text.split(/\r?\n/);
  const sections: { number: number; title: string; status: string; lines: string[] }[] = [];
  let fenced = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const m = fenced ? null : HEADING.exec(line);
    if (m) sections.push({ number: Number(m[1]), title: m[2] ?? '', status: (m[3] ?? '').toLowerCase(), lines: [line] });
    else sections[sections.length - 1]?.lines.push(line);
  }
  const last = sections[sections.length - 1];
  if (last) {
    // Only trailing lines of the file go (Tests:, Open findings:), and the blank lines around them.
    while (last.lines.length > 1) {
      const tail = last.lines[last.lines.length - 1] ?? '';
      if (tail.trim() === '' || TRAILER.test(tail)) last.lines.pop();
      else break;
    }
  }
  const open = sections
    .filter((s) => s.status === 'open')
    .map((s) => ({ number: s.number, title: s.title, why: whyOf(s.lines), text: s.lines.join('\n').trim() }));
  const cleared = sections.filter((s) => s.status === 'cleared').length;
  return { open, cleared, parsed: open.length > 0, raw: text };
}

/** "1 finding is still open after the re-check", "2 findings are still open after the re-check". */
export function stillOpenLine(open: number): string {
  return `${open} ${open === 1 ? 'finding is' : 'findings are'} still open after the re-check`;
}

/** What each button of the findings card does, one line each. */
export const FIX_AGAIN_LINE = 'Fix again starts another fix step on the open findings.';
export const OPEN_ANYWAY_LINE = 'Open the PR anyway opens it with them listed as known issues.';

/** "2 cleared", or "" when none. */
export function clearedLine(cleared: number): string {
  return cleared > 0 ? `${cleared} cleared` : '';
}
