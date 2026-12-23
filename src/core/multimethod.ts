// What the method asks of a step for a multi-repo job, and how the app reads it back (D41, MR6; docs/multi-repo.md). Pure.
//
//  - brief.md's `## Repos`: understand's PROPOSAL of the repos a job needs, and the order they merge in. Only the engineer adds a repo.
//  - findings.md: each finding's `Repo:` line, and the `## Contract check` the review must write.
//
// Nothing here is read for a single-repo job: a brief with no `## Repos` and findings with no `Repo:` lines read as before.

import { MAX_REPOS } from './multirepo.js';

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The lines of a `## <heading>` section (to the next `## ` heading), outside fenced code; null when there is no such heading. */
function sectionOf(md: string, heading: RegExp): string[] | null {
  let inside = false;
  let found = false;
  let fenced = false;
  const out: string[] = [];
  for (const line of md.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (!fenced && /^##\s/.test(line)) {
      inside = heading.test(line);
      found = found || inside;
      continue;
    }
    if (inside) out.push(line);
  }
  return found ? out : null;
}

export interface BriefRepo {
  /** The repo's name as ARIADNE knows it (repos.json), whatever case the brief used. */
  name: string;
  role: 'primary' | 'extra';
  /** The repo that merges before this one, as named in the list; null when the brief states none. */
  after: string | null;
  /** The one line of why, or ''. */
  why: string;
}

/** What brief.md's `## Repos` proposes: the repos in MERGE ORDER (the order the card and the plan show). */
export interface ReposProposal {
  repos: BriefRepo[];
}

/** Null: the brief has no `## Repos` (every single-repo brief). Else the proposal, or why it can't be used. */
export type BriefReposResult = { ok: ReposProposal } | { error: string } | null;

/**
 * The repos in merge order: stable by position, each only once the repo it names (`after`) is placed. Null for a loop, which never
 * places. The one ordering the brief's list and the prompts both use, so neither guesses.
 */
export function mergeOrder<T extends { name: string; after: string | null }>(repos: readonly T[]): T[] | null {
  const ordered: T[] = [];
  while (ordered.length < repos.length) {
    const next = repos.find((r) => !ordered.includes(r) && (r.after === null || ordered.some((o) => same(o.name, r.after as string))));
    if (next === undefined) return null;
    ordered.push(next);
  }
  return ordered;
}

const ITEM =/^\s*[-*]\s+`?([^\s`(:]+)`?\s*\(\s*(primary|extra)\s*(?:,\s*after\s*:\s*`?([^\s`),]+)`?\s*)?\)\s*(?:[:–—-]\s*)?(.*)$/i;

/**
 * brief.md's `## Repos`: one list item per repo, `- name (primary)` or `- name (extra, after: other)`, then one line of why
 * (after a dash or colon on the item's line, or on the lines under it). `known` are the repos ARIADNE knows (repos.json); a name
 * it doesn't know, in the list or in an `after:`, is an error NAMING it. Exactly one primary, at most `MAX_REPOS` repos, no
 * repo twice (case ignored), no `after:` loop. The repos come back in merge order: after the repo each names, else as listed
 * (a stable order, never a guess about one the brief didn't state).
 */
export function parseBriefRepos(brief: string, known: readonly string[]): BriefReposResult {
  const lines = sectionOf(brief, /^##\s+repos\b/i);
  if (lines === null) return null;
  const fail = (why: string): { error: string } => ({ error: `brief.md's ## Repos ${why}` });
  const knownName = (name: string): string | null => known.find((k) => same(k, name)) ?? null;
  const items: BriefRepo[] = [];
  const afters: (string | null)[] = [];
  for (const raw of lines) {
    if (raw.trim() === '') continue;
    const m = ITEM.exec(raw);
    if (m === null) {
      if (/^\s*[-*]\s/.test(raw)) return fail(`has a line that is not "- name (primary)" or "- name (extra, after: other)": ${raw.trim().slice(0, 80)}`);
      const last = items.at(-1);
      if (last !== undefined) last.why = `${last.why} ${raw.trim().replace(/^why\s*:\s*/i, '')}`.trim();
      continue;
    }
    const name = knownName(m[1] ?? '');
    if (name === null) return fail(`names "${m[1]}", which is not a repo ARIADNE knows${known.length > 0 ? ` (it knows: ${known.join(', ')})` : ''}`);
    if (items.some((i) => same(i.name, name))) return fail(`lists ${name} twice`);
    items.push({ name, role: (m[2] ?? '').toLowerCase() === 'primary' ? 'primary' : 'extra', after: null, why: (m[4] ?? '').trim().replace(/^why\s*:\s*/i, '') });
    afters.push(m[3] ?? null);
  }
  if (items.length === 0) return fail('lists no repo');
  const primaries = items.filter((i) => i.role === 'primary');
  if (primaries.length !== 1) return fail(primaries.length === 0 ? 'has no primary repo' : `has ${primaries.length} primary repos: a job has one`);
  if (items.length > MAX_REPOS) return fail(`lists ${items.length} repos: a job has at most ${MAX_REPOS}`);
  for (const [i, item] of items.entries()) {
    const after = afters[i];
    if (after === null || after === undefined) continue;
    const named = items.find((o) => same(o.name, after));
    if (named === undefined) {
      const kn = knownName(after);
      return fail(kn === null ? `says ${item.name} is after "${after}", which is not a repo ARIADNE knows` : `says ${item.name} is after ${kn}, which is not in the list`);
    }
    if (named === item) return fail(`says ${item.name} is after itself`);
    item.after = named.name;
  }
  const ordered = mergeOrder(items);
  if (ordered === null) return fail(`has an "after:" loop (${items.map((i) => i.name).join(', ')})`);
  return { ok: { repos: ordered } };
}

/** The repo list as the card and the plan show it, in merge order: `1. web (primary)`, `2. api (extra, after web): why`. */
export function proposalLines(p: ReposProposal): string[] {
  return p.repos.map((r, i) => `${i + 1}. ${r.name} (${r.role}${r.after !== null ? `, after ${r.after}` : ''})${r.why !== '' ? `: ${r.why}` : ''}`);
}

/** One finding of findings.md: its number, heading, state, and the repo it is for (null: it names none, or one the job lacks). */
export interface FindingRepo {
  n: number;
  title: string;
  open: boolean;
  repo: string | null;
}

/**
 * Each numbered finding (`## N. <what> (open|cleared)`) with its `Repo: <name>` line, matched to `repos` ignoring case. A heading
 * that isn't numbered (`## Contract check`) is not a finding. A finding with no `Repo:` line has repo null.
 */
export function parseFindingRepos(findings: string, repos: readonly string[]): FindingRepo[] {
  const out: FindingRepo[] = [];
  let cur: FindingRepo | null = null;
  let fenced = false;
  for (const line of findings.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    if (/^##\s/.test(line)) {
      const h = /^##\s+(\d+)\.\s+(.*?)\s*\((open|cleared)\)\s*$/i.exec(line);
      cur = h ? { n: Number(h[1]), title: h[2] ?? '', open: (h[3] ?? '').toLowerCase() === 'open', repo: null } : null;
      if (cur) out.push(cur);
      continue;
    }
    if (cur !== null && cur.repo === null) {
      const r = /^[\s*_>-]*repo[\s*_]*:[\s*_]*`?(.+?)`?[\s*_]*$/i.exec(line);
      if (r) cur.repo = repos.find((n) => same(n, (r[1] ?? '').trim())) ?? null;
    }
  }
  return out;
}

/**
 * The repos a fix or recheck must work in: those with an open finding, in `repos`' order. A finding that names no repo (or one
 * the job lacks) could be in any, so it names them all. No open finding gives none.
 */
export function affectedRepos(findings: string, repos: readonly string[]): string[] {
  const open = parseFindingRepos(findings, repos).filter((f) => f.open);
  if (open.some((f) => f.repo === null)) return [...repos];
  return repos.filter((r) => open.some((f) => f.repo === r));
}

/** One contract the review checked: what it is, whether the two sides agree, and the finding it raised when they don't. */
export interface ContractEntry {
  contract: string;
  mismatch: boolean;
  /** The finding number a mismatch names (`finding 2`), or null. */
  finding: number | null;
}

/** findings.md's `## Contract check`: absent, or each list item as an entry. */
export function parseContractCheck(findings: string): { present: boolean; contracts: ContractEntry[] } {
  const lines = sectionOf(findings, /^##\s+contract check\b/i);
  if (lines === null) return { present: false, contracts: [] };
  const contracts = lines
    .filter((l) => /^\s*[-*]\s+\S/.test(l))
    .map((l) => {
      const text = l.replace(/^\s*[-*]\s+/, '').trim();
      // The item ENDS with its status: `ok` or `mismatch, finding 2`, after a colon, comma or space (file:line pairs put colons
      // earlier in the item, so the text after the last colon is not the status). Only that trailing status counts, so a
      // contract's own name or a why that says "mismatch" is not read as one.
      const status = /(?:^|[\s:;,])(ok|mismatch(?:\s*,?\s*finding\s*#?\d+)?)\s*\.?$/i.exec(text)?.[1] ?? '';
      const f = /\bfinding\s*#?(\d+)/i.exec(status);
      return { contract: text.split(/:\s/)[0] ?? text, mismatch: /^mismatch\b/i.test(status), finding: f ? Number(f[1]) : null };
    });
  return { present: true, contracts };
}

/** A review's contract check as the app judges it: written at all, and every mismatch backed by an open finding for a repo. */
export interface ContractResult {
  present: boolean;
  /** Why the check can't be accepted, or null: missing, no contract listed, or a mismatch with no open finding for a repo at fault. */
  problem: string | null;
  /** Each mismatch with the repo at fault (from its finding's `Repo:` line). */
  mismatches: { contract: string; finding: number; repo: string }[];
}

export function contractCheckOf(findings: string, repos: readonly string[]): ContractResult {
  const check = parseContractCheck(findings);
  if (!check.present) return { present: false, problem: 'findings.md has no "## Contract check" section: a job across repos must list each contract (or say there is none)', mismatches: [] };
  if (check.contracts.length === 0) return { present: true, problem: 'the "## Contract check" lists no contract: write one item per contract, or say there is none', mismatches: [] };
  const found = parseFindingRepos(findings, repos);
  const mismatches: ContractResult['mismatches'] = [];
  for (const c of check.contracts.filter((x) => x.mismatch)) {
    const f = c.finding === null ? undefined : found.find((x) => x.n === c.finding);
    if (f === undefined || !f.open) {
      return { present: true, problem: `the contract check lists a mismatch (${c.contract}) with no open finding for it: a mismatch is a finding`, mismatches: [] };
    }
    if (f.repo === null) return { present: true, problem: `finding ${f.n} is a contract mismatch (${c.contract}) but names no repo: give it a "Repo:" line for the repo that is wrong`, mismatches: [] };
    mismatches.push({ contract: c.contract, finding: f.n, repo: f.repo });
  }
  return { present: true, problem: null, mismatches };
}
