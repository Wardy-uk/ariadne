// The app's Jira writes, and the reads that draft them, through twg's own commands (twg keeps its own login; twg
// 1.5.0 has no `api` command). Each write is made only after Nick approves it on the card, and each is read back: a
// status must hold, an assignee and a field must read back as set, an internal note must come back internal. twg can't
// make a comment internal after the fact, so a note that comes back public fails loudly for Nick to fix in Jira at
// once (the 19 Nov incident).

import { randomUUID } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JiraFacts } from '../core/jira.js';
import type { JiraWrite, Job } from '../core/job.js';
import type { Exec } from './exec.js';
import { twgJson } from './twg.js';

/** Worked on by Labs, a multi-select on NT, and its "yes" option. */
export const LABS_FIELD = 'customfield_15319';
export const LABS_YES = '14585';

/** Nurtur Product, on NT tickets: which product a customer's ticket is about. */
export const PRODUCT_FIELD = 'customfield_13183';

/** Chapter, on ND work items, and Current Tier, on NT: a triage run's filters (their choices are read from Jira, never listed here). */
export const CHAPTER_FIELD = 'customfield_15392';
export const TIER_FIELD = 'customfield_12981';

/**
 * Acceptance Criteria, on ND work items (a text field; found with `twg jira workitem field create-metadata --space ND
 * --type Task`, 13 Dec 2026). Add a job's From Jira reads it as a ticked item's done when.
 */
export const ACCEPTANCE_FIELD = 'customfield_10600';

interface Issue {
  key: string;
  summary?: string;
  status?: { name?: string };
  assignee?: { accountId?: string } | null;
  issuelinks?: { inwardIssue?: { key?: string }; outwardIssue?: { key?: string } }[];
  [LABS_FIELD]?: { id?: string }[] | null;
  [PRODUCT_FIELD]?: { value?: string } | null;
}

/** One ticket, by named fields only (`twg jira workitem get`: fields come flattened on each issue). */
async function getIssue(exec: Exec, key: string, fields: string): Promise<Issue> {
  const r = (await twgJson(exec, ['jira', 'workitem', 'get', key, '--fields', fields])) as { data?: Issue[] };
  const issue = r.data?.[0];
  if (!issue) throw new Error(`twg read no ${key}`);
  return issue;
}

function linkedNts(issue: Issue): string[] {
  const keys = (issue.issuelinks ?? []).map((l) => (l.inwardIssue ?? l.outwardIssue)?.key ?? '').filter((k) => /^NT-\d+$/.test(k));
  return [...new Set(keys)];
}

export async function jiraMe(exec: Exec): Promise<JiraFacts['me']> {
  const me = ((await twgJson(exec, ['user', 'get'])) as { data?: { accountId?: string; name?: string } }).data;
  if (!me?.accountId) throw new Error('twg user get gave no account');
  return { accountId: me.accountId, name: me.name ?? '' };
}

/** What a moment's writes are drafted from: one read of the job's ticket, named fields only. */
export async function readFacts(exec: Exec, job: Job, me: JiraFacts['me']): Promise<JiraFacts> {
  const key = job.ticketKey ?? '';
  if (/^NT-\d+$/.test(key)) return { me, nd: null, nts: [key] };
  if (!/^ND-\d+$/.test(key)) return { me, nd: null, nts: [] };
  const issue = await getIssue(exec, key, 'status,assignee,issuelinks');
  return {
    me,
    nd: { key, status: issue.status?.name ?? '', assigneeId: issue.assignee?.accountId ?? null },
    nts: linkedNts(issue),
  };
}

/**
 * The Nurtur Product a ticket is about: its own, or for an ND ticket the first its linked NTs name. Null when none
 * says. "Not A Nurtur Product" counts as none.
 */
export async function ticketProduct(exec: Exec, key: string): Promise<string | null> {
  if (!/^(ND|NT)-\d+$/.test(key)) return null;
  const productOf = (i: Issue): string | null => {
    const v = i[PRODUCT_FIELD]?.value ?? null;
    return v && v !== 'Not A Nurtur Product' ? v : null;
  };
  const issue = await getIssue(exec, key, key.startsWith('ND-') ? `${PRODUCT_FIELD},issuelinks` : PRODUCT_FIELD);
  const own = productOf(issue);
  if (own || key.startsWith('NT-')) return own;
  for (const nt of linkedNts(issue).slice(0, 3)) {
    const p = productOf(await getIssue(exec, nt, PRODUCT_FIELD));
    if (p) return p;
  }
  return null;
}

/** A ticket's own summary, for a ticket job's title: one read of the `summary` field only. Null when it has none. */
export async function ticketSummary(exec: Exec, key: string): Promise<string | null> {
  if (!/^[A-Z][A-Z0-9]*-\d+$/.test(key)) return null;
  const summary = (await getIssue(exec, key, 'summary')).summary?.trim();
  return summary ? summary : null;
}

/** Makes one approved write and reads it back. Returns what happened; throws with why it failed. */
export async function writeJira(exec: Exec, w: JiraWrite, now: () => Date = () => new Date()): Promise<string> {
  switch (w.kind) {
    case 'assign':
      return assign(exec, w.ticket, w.value);
    case 'transition':
      return transition(exec, w.ticket, w.value, w.comment);
    case 'internal-note':
      return internalNote(exec, w.ticket, w.value, now);
    case 'comment':
      return plainComment(exec, w.ticket, w.value, now);
    case 'labs':
      return workedOnByLabs(exec, w.ticket);
    case 'read':
      throw new Error('a read is not a write');
  }
}

async function assign(exec: Exec, key: string, accountId: string): Promise<string> {
  await twgJson(exec, ['jira', 'workitem', 'update', '--id', key, '--assignee', accountId]);
  const now = (await getIssue(exec, key, 'assignee')).assignee?.accountId ?? null;
  if (now !== accountId) throw new Error(`${key} was assigned, but doesn't read back as assigned to that account`);
  return 'assigned, read back';
}

async function transition(exec: Exec, key: string, status: string, comment: string | null): Promise<string> {
  // With no --transition-id, twg only lists the transitions on offer: a read.
  const listed = (await twgJson(exec, ['jira', 'workitem', 'transition', '--id', key])) as {
    data?: { transitions?: { id: string; name: string; toName?: string }[] };
  };
  const offered = listed.data?.transitions ?? [];
  const t = offered.find((x) => (x.toName ?? '').toLowerCase() === status.toLowerCase());
  if (!t) {
    const from = (await getIssue(exec, key, 'status')).status?.name ?? 'its status';
    throw new Error(`${key} can't move to ${status} from ${from}; it offers ${offered.map((x) => x.toName ?? x.name).join(', ') || 'nothing'}`);
  }
  const withComment = comment ? ['--transition-comment', comment, '--transition-comment-format', 'plain'] : [];
  await twgJson(exec, ['jira', 'workitem', 'transition', '--id', key, '--transition-id', t.id, ...withComment]);
  // The order of writes ends by re-reading the status: an automation may have moved it straight back.
  const now = (await getIssue(exec, key, 'status')).status?.name ?? '';
  if (now.toLowerCase() !== status.toLowerCase()) throw new Error(`${key} was moved to ${status}, but now reads ${now}`);
  return `moved to ${now}${comment ? ', with the comment' : ''}`;
}

interface Comment {
  id?: string;
  created?: string;
  jsdPublic?: boolean;
}

async function internalNote(exec: Exec, key: string, text: string, now: () => Date): Promise<string> {
  // The note goes through a file of its own, so no ticket text is ever on a command line. Never a folder: the app
  // deletes nothing recursively but the PR step's temp folder.
  const file = join(tmpdir(), `work-loop-note-${randomUUID()}.txt`);
  writeFileSync(file, text, { flag: 'wx' });
  const since = now().getTime() - 60_000;
  let created: unknown;
  try {
    created = await twgJson(exec, ['jira', 'workitem', 'comment', 'create', '--issue-id', key, '--internal', '--body-file', file, '--body-format', 'plain']);
  } finally {
    unlinkSync(file);
  }
  const d = (created as { data?: { id?: string; comment?: { id?: string } } }).data;
  const id = d?.id ?? d?.comment?.id ?? null;
  const recent = ((await twgJson(exec, ['jira', 'workitem', 'comment', 'query', '--issue-id', key, '--first', '10', '--order-by=-created'])) as {
    data?: Comment[];
  }).data ?? [];
  // By the id twg gave back; failing that, the newest comment made since the write.
  const note = id !== null ? recent.find((c) => c.id === id) : recent.find((c) => Date.parse(c.created ?? '') >= since);
  if (!note) throw new Error(`the note on ${key} was sent, but can't be found to read back: check ${key} in Jira now, it may be public`);
  if (note.jsdPublic === false) return `internal note ${note.id ?? ''} added, read back as internal`;
  throw new Error(
    `THE NOTE ON ${key} CAME BACK PUBLIC (comment ${note.id ?? '?'}, jsdPublic ${String(note.jsdPublic)}). twg can't make a comment internal: ` +
      `make it internal in Jira now, or delete it. The customer may have had it by email: tell the Customer Care owner.`,
  );
}

/**
 * An ordinary comment, for a finding on an ND ticket only: ND has no customer access, so every comment there is
 * internal. Refused on any other ticket, whatever asked, so a customer-facing ticket (NT) can never get a public comment:
 * it gets an internal note, read back, instead.
 */
async function plainComment(exec: Exec, key: string, text: string, now: () => Date): Promise<string> {
  if (!/^ND-\d+$/.test(key)) {
    throw new Error(`won't write a plain comment on ${key}: only ND tickets take one. A customer-facing ticket gets an internal note, never a public comment`);
  }
  const file = join(tmpdir(), `work-loop-comment-${randomUUID()}.txt`);
  writeFileSync(file, text, { flag: 'wx' });
  const since = now().getTime() - 60_000;
  let created: unknown;
  try {
    created = await twgJson(exec, ['jira', 'workitem', 'comment', 'create', '--issue-id', key, '--body-file', file, '--body-format', 'plain']);
  } finally {
    unlinkSync(file);
  }
  const d = (created as { data?: { id?: string; comment?: { id?: string } } }).data;
  const id = d?.id ?? d?.comment?.id ?? null;
  const recent = ((await twgJson(exec, ['jira', 'workitem', 'comment', 'query', '--issue-id', key, '--first', '10', '--order-by=-created'])) as {
    data?: Comment[];
  }).data ?? [];
  const found = id !== null ? recent.find((c) => c.id === id) : recent.find((c) => Date.parse(c.created ?? '') >= since);
  if (!found) throw new Error(`the comment on ${key} was sent, but can't be found to read back: check ${key} in Jira`);
  return `comment ${found.id ?? ''} added, read back`;
}

async function workedOnByLabs(exec: Exec, key: string): Promise<string> {
  const options = async (): Promise<string[]> => ((await getIssue(exec, key, LABS_FIELD))[LABS_FIELD] ?? []).map((o) => o.id ?? '');
  const before = await options();
  if (before.includes(LABS_YES)) return 'Worked on by Labs was already yes';
  // A multi-select is set whole: keep what it had, and add yes.
  const value = [...before.filter((id) => id !== ''), LABS_YES].map((id) => ({ id }));
  await twgJson(exec, ['jira', 'workitem', 'update', '--id', key, '--fields-json', JSON.stringify({ [LABS_FIELD]: value })]);
  if (!(await options()).includes(LABS_YES)) throw new Error(`Worked on by Labs was set on ${key}, but doesn't read back as yes`);
  return 'Worked on by Labs set to yes';
}
