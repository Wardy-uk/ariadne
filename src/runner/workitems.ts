// Add a job's From Jira: the work item list and the read of each ticked one, and each project's kept search, all
// through twg as Nick, read only. Only `twg jira workitem query`, `get` and `comment query` are run from here (the last
// for a triage run's latest comment date), and, for a triage run's My tickets and By filter lists, the paged `query` and the
// read-only `field create-metadata` and `types query` that give the Chapter and Current Tier choices: nothing in this file writes to Jira, and a ticked item becomes a planned job
// only through Nick's Add (projects.ts).
//
// Like Up next, none of it reads while twg's account isn't confirmed on Setup (`accountHold`): it says why instead.

import { type TicketHolder, newMatches } from '../core/project.js';
import { RUN_LIST_MAX, type TriageFacts, type TriageSearch, triageSearchJql } from '../core/triagerun.js';
import {
  WORK_ITEMS_MAX,
  type WorkItemFull,
  type WorkItemQuery,
  type WorkItemRow,
  parseKeys,
  queryJql,
  workItemFullOf,
  workItemRowOf,
} from '../core/workitem.js';
import type { Exec } from './exec.js';
import { ACCEPTANCE_FIELD, CHAPTER_FIELD, TIER_FIELD } from './jira.js';
import { twgJson } from './twg.js';

/** What a row reads: never the description, which only a ticked item's read takes. */
export const ROW_FIELDS = 'summary,status,priority,parent,issuelinks';
/** What a ticked item's read takes, once, to become a planned job. */
export const FULL_FIELDS = `summary,priority,description,${ACCEPTANCE_FIELD}`;

/** The work items a JQL query finds, in its order, as rows. */
export async function findWorkItems(exec: Exec, jql: string, limit = WORK_ITEMS_MAX): Promise<WorkItemRow[]> {
  const out = await twgJson(exec, ['jira', 'workitem', 'query', '--jql', jql, '--fields', ROW_FIELDS, '--limit', String(limit)]);
  const issues = (out as { data?: { issues?: unknown[] } }).data?.issues;
  if (!Array.isArray(issues)) throw new Error('twg gave no issues list');
  return issues.map(workItemRowOf);
}

/** One work item in full: its summary, priority, description and acceptance criteria. */
export async function readWorkItem(exec: Exec, key: string): Promise<WorkItemFull> {
  const out = (await twgJson(exec, ['jira', 'workitem', 'get', key, '--fields', FULL_FIELDS])) as { data?: unknown[] };
  const issue = out.data?.[0];
  if (!issue) throw new Error(`twg read no ${key}`);
  return workItemFullOf(issue, ACCEPTANCE_FIELD);
}

/** What a triage run reads of each key, once: never the description. */
export const TRIAGE_FIELDS = 'summary,status,created,assignee,issuelinks';

/** One `twg jira workitem get` of a triage run's key: summary, status, created, assignee and links. Read only. */
export async function readTriageFacts(exec: Exec, key: string): Promise<TriageFacts> {
  const out = (await twgJson(exec, ['jira', 'workitem', 'get', key, '--fields', TRIAGE_FIELDS])) as { data?: unknown[] };
  const issue = out.data?.[0];
  if (!issue || typeof issue !== 'object') throw new Error(`twg read no ${key}`);
  const raw = issue as Record<string, unknown>;
  const row = workItemRowOf(issue);
  const at = (name: string): unknown => (name in raw ? raw[name] : (raw.fields as Record<string, unknown> | undefined)?.[name]);
  const who = at('assignee');
  const w = who !== null && typeof who === 'object' ? (who as Record<string, unknown>) : null;
  const assignee = w === null ? null : [w.displayName, w.name, w.accountId].find((v): v is string => typeof v === 'string' && v !== '') ?? null;
  const created = at('created');
  return {
    key,
    summary: row.summary,
    status: row.status,
    created: typeof created === 'string' ? created : '',
    assignee,
    links: row.links.map((l) => ({ type: l.type, key: l.key })),
  };
}

/** A linked blocker's status, and nothing else: one read. Null when it has none. */
export async function readStatus(exec: Exec, key: string): Promise<string | null> {
  const out = (await twgJson(exec, ['jira', 'workitem', 'get', key, '--fields', 'status'])) as { data?: unknown[] };
  const status = workItemRowOf(out.data?.[0]).status;
  return status === '' ? null : status;
}

/** When a ticket's latest comment was made (ISO), one read of the newest comment only; null with none. */
export async function latestCommentAt(exec: Exec, key: string): Promise<string | null> {
  const out = (await twgJson(exec, ['jira', 'workitem', 'comment', 'query', '--issue-id', key, '--first', '1', '--order-by=-created'])) as {
    data?: { created?: string }[];
  };
  const created = out.data?.[0]?.created;
  return typeof created === 'string' && created !== '' ? created : null;
}

/** A search's answer for the window: its rows, or why there are none (the account hold, a bad key, twg's error). */
export type FindOutcome = { rows: WorkItemRow[] } | { why: string };

/** From Jira's Find: the query checked first (a bad key never reaches twg), then one read, unless the hold is on. */
export async function findByQuery(exec: Exec, query: WorkItemQuery, accountHold: string | null): Promise<FindOutcome> {
  const jql = queryJql(query);
  if (typeof jql !== 'string') return { why: jql.refused };
  if (accountHold !== null) return { why: accountHold };
  try {
    return { rows: await findWorkItems(exec, jql) };
  } catch (err) {
    return { why: message(err) };
  }
}

/** The ticked items read in full, one at a time, unless the hold is on. */
export async function readByKeys(exec: Exec, keys: string[], accountHold: string | null): Promise<{ items: WorkItemFull[] } | { why: string }> {
  const checked = parseKeys(keys.join(' '));
  if (typeof checked === 'string') return { why: checked };
  if (accountHold !== null) return { why: accountHold };
  const items: WorkItemFull[] = [];
  try {
    for (const key of checked) items.push(await readWorkItem(exec, key));
  } catch (err) {
    return { why: message(err) };
  }
  return { items };
}

// ---- A triage run's lists: My tickets and By filter. Reads only; none names a description.

/** What a listed ticket reads: never the description. */
export const LIST_FIELDS = 'summary,status,created';
/** One page of a list. */
export const LIST_PAGE = 100;

/** One ticket in a triage run's list. */
export interface ListedTicket {
  key: string;
  summary: string;
  status: string;
  /** Jira `created`, ISO, or ''. */
  created: string;
}

export interface ListedTickets {
  rows: ListedTicket[];
  /** The list was cut at the cap (or twg could not give the next page): there are more than `rows`. */
  truncated: boolean;
}

function listedOf(issue: unknown): ListedTicket {
  const raw = (issue !== null && typeof issue === 'object' ? issue : {}) as Record<string, unknown>;
  const fields = (raw.fields !== null && typeof raw.fields === 'object' ? raw.fields : {}) as Record<string, unknown>;
  const at = (name: string): unknown => (name in raw ? raw[name] : fields[name]);
  const status = at('status');
  const statusName = typeof status === 'string' ? status : status !== null && typeof status === 'object' ? (status as { name?: unknown }).name : '';
  const summary = at('summary');
  const created = at('created');
  return {
    key: typeof raw.key === 'string' ? raw.key : '',
    summary: typeof summary === 'string' ? summary : '',
    status: typeof statusName === 'string' ? statusName : '',
    created: typeof created === 'string' ? created : '',
  };
}

/**
 * Every ticket a JQL query finds, a page at a time: `--first <pageSize>`, then `--after <cursor>` while twg says there is a next
 * page, so a list past 100 is whole. It stops at `max` tickets (`truncated`), when a page is empty, or when twg says more but gives no
 * cursor (also `truncated`: there is more than it could read). Each call names its fields (`LIST_FIELDS`) and reads only.
 */
export async function findAllWorkItems(exec: Exec, jql: string, opts: { pageSize?: number; max?: number } = {}): Promise<ListedTickets> {
  const pageSize = opts.pageSize ?? LIST_PAGE;
  const max = opts.max ?? RUN_LIST_MAX;
  const rows: ListedTicket[] = [];
  let after: string | null = null;
  for (;;) {
    const out = (await twgJson(exec, ['jira', 'workitem', 'query', '--jql', jql, '--fields', LIST_FIELDS, '--first', String(pageSize), ...(after === null ? [] : ['--after', after])])) as {
      data?: { issues?: unknown[]; pageInfo?: unknown };
      pageInfo?: unknown;
    };
    const issues = out.data?.issues;
    if (!Array.isArray(issues)) throw new Error('twg gave no issues list');
    const room = max - rows.length;
    for (const i of issues.slice(0, room)) rows.push(listedOf(i));
    const cut = issues.length > room;
    const info = (out.pageInfo ?? out.data?.pageInfo ?? {}) as { hasNextPage?: unknown; nextCursor?: unknown };
    const more = info.hasNextPage === true && issues.length > 0;
    const cursor = typeof info.nextCursor === 'string' && info.nextCursor !== '' ? info.nextCursor : null;
    if (cut) return { rows, truncated: true };
    if (!more) return { rows, truncated: false };
    if (rows.length >= max || cursor === null) return { rows, truncated: true };
    after = cursor;
  }
}

/** The Chapter and Current Tier choices, as Jira lists them (the same order), read from the fields' own create metadata. */
export interface TriageChoicesRead {
  chapters: string[];
  tiers: string[];
}

/** The allowed values of one field on one issue type, in Jira's order; null when the type doesn't have the field. */
async function allowedValuesOn(exec: Exec, project: string, type: string, fieldId: string): Promise<string[] | null> {
  const out = (await twgJson(exec, ['jira', 'workitem', 'field', 'create-metadata', '--space', project, '--type', type])) as {
    data?: { fields?: { id?: string; allowedValues?: { value?: unknown }[] }[] };
  };
  const field = out.data?.fields?.find((f) => f.id === fieldId);
  if (field === undefined) return null;
  return (field.allowedValues ?? []).map((v) => v.value).filter((v): v is string => typeof v === 'string' && v !== '');
}

/** A project's issue types worth looking at: not a subtask, not a "[System]" one, in twg's order. */
async function typeNamesOf(exec: Exec, project: string): Promise<string[]> {
  const out = (await twgJson(exec, ['jira', 'workitem', 'types', 'query', '--project', project])) as { data?: { name?: unknown; subtask?: unknown }[] };
  return (out.data ?? []).filter((t) => typeof t.name === 'string' && !t.name.startsWith('[System]') && t.subtask !== true).map((t) => t.name as string);
}

/**
 * The Chapter values (ND's `Task` type has the field) and the Current Tier values (NT has no Task type: the first of its own types
 * that has the field). Only the field ids are fixed in code; every value is Jira's. Throws naming the field when it isn't found.
 */
export async function readTriageChoices(exec: Exec): Promise<TriageChoicesRead> {
  const chapters = await allowedValuesOn(exec, 'ND', 'Task', CHAPTER_FIELD);
  if (chapters === null) throw new Error(`Chapter (${CHAPTER_FIELD}) isn't on ND's Task type`);
  for (const type of await typeNamesOf(exec, 'NT')) {
    const tiers = await allowedValuesOn(exec, 'NT', type, TIER_FIELD).catch(() => null);
    if (tiers !== null) return { chapters, tiers };
  }
  throw new Error(`Current Tier (${TIER_FIELD}) isn't on any NT issue type`);
}

/** The choices read once and kept in memory; a failed read is not kept, so the next ask reads again. */
export class TriageChoices {
  private kept: Promise<TriageChoicesRead> | null = null;

  constructor(private readonly exec: Exec) {}

  /** The choices, or why not (the account hold first: nothing is read while it is on). */
  async get(accountHold: string | null): Promise<TriageChoicesRead | { why: string }> {
    if (accountHold !== null) return { why: accountHold };
    this.kept ??= readTriageChoices(this.exec);
    try {
      return await this.kept;
    } catch (err) {
      this.kept = null;
      return { why: message(err) };
    }
  }
}

/** My tickets and By filter's Find: the hold first, then the search checked, then the paged read. */
export async function findForTriage(exec: Exec, search: TriageSearch, accountHold: string | null): Promise<ListedTickets | { why: string }> {
  if (accountHold !== null) return { why: accountHold };
  const jql = triageSearchJql(search);
  if (typeof jql !== 'string') return { why: jql.refused };
  try {
    return await findAllWorkItems(exec, jql);
  } catch (err) {
    return { why: message(err) };
  }
}

/** A project with its kept search, as SavedSearches reads it: a project view fits. */
export type SearchingProject = TicketHolder & { search?: { name: string; jql: string } | undefined };

/** One project's kept search as last read: its new matches (in no project yet), or why the read failed. */
export interface SearchFound {
  /** The search's name, "Feedback for me" or Nick's. */
  name: string;
  /** Its matches that aren't a planned job's ticket in any project, as the projects stand now. */
  keys: string[];
  error: string | null;
  readAt: string | null;
}

export interface SavedSearchesView {
  /** By project name: only projects with a kept search that has been read (or failed). */
  projects: Record<string, SearchFound>;
  reading: boolean;
  /** Why no search is read now (twg's account not confirmed), or null. */
  accountHold: string | null;
}

export interface SavedSearchesOptions {
  exec: Exec;
  /** The projects as they stand: each one's kept search, and every planned job's ticket. */
  projects: () => SearchingProject[];
  onChange: () => void;
  /** Why Jira mustn't be read now, or null. While it gives a why, a refresh reads nothing. */
  accountHold?: () => string | null;
  now?: () => Date;
}

/**
 * Each project's kept search, read on refresh (startup, every 30 minutes, the header's Refresh, opening a project
 * screen, the hold lifting), one read at a time, held in memory. New matches are worked out against the projects as
 * they stand at each view, so adding one drops the count with no read. It never writes a file or adds a job.
 */
export class SavedSearches {
  /** By project name: the search read (its JQL, to know it still is the kept one), and every key it matched. */
  private readonly found = new Map<string, { name: string; jql: string; keys: string[]; error: string | null; readAt: string }>();
  private reading: Promise<void> | null = null;
  private lastRead: number | null = null;
  private skippedOnHold = false;

  constructor(private readonly opts: SavedSearchesOptions) {}

  private hold(): string | null {
    return this.opts.accountHold?.() ?? null;
  }

  view(): SavedSearchesView {
    const projects = this.opts.projects();
    const out: Record<string, SearchFound> = {};
    for (const p of projects) {
      const got = this.found.get(p.name);
      if (!p.search || !got || got.jql !== p.search.jql) continue;
      out[p.name] = { name: p.search.name, keys: newMatches(got.keys, projects), error: got.error, readAt: got.readAt };
    }
    return { projects: out, reading: this.reading !== null, accountHold: this.hold() };
  }

  /** The keys a project's kept search offers now: matched, and in no project yet. Empty before a read. */
  newFor(name: string): string[] {
    return this.view().projects[name]?.keys ?? [];
  }

  /**
   * Reads every kept search. A read going is shared, not repeated; nothing is read while the hold is on. With
   * `maxAgeMs` (opening a project screen), a read that ended less than that long ago is enough.
   */
  refresh(maxAgeMs?: number): Promise<void> {
    if (this.reading === null && this.hold() !== null) {
      this.skippedOnHold = true;
      this.opts.onChange();
      return Promise.resolve();
    }
    const now = (this.opts.now?.() ?? new Date()).getTime();
    if (this.reading === null && maxAgeMs !== undefined && this.lastRead !== null && now - this.lastRead < maxAgeMs) return Promise.resolve();
    this.skippedOnHold = false;
    this.reading ??= this.read().finally(() => {
      this.reading = null;
      this.lastRead = (this.opts.now?.() ?? new Date()).getTime();
      this.opts.onChange();
    });
    return this.reading;
  }

  private async read(): Promise<void> {
    for (const p of this.opts.projects()) {
      if (!p.search) {
        this.found.delete(p.name);
        continue;
      }
      const { name, jql } = p.search;
      const readAt = (this.opts.now?.() ?? new Date()).toISOString();
      try {
        const rows = await findWorkItems(this.opts.exec, jql);
        this.found.set(p.name, { name, jql, keys: rows.map((r) => r.key), error: null, readAt });
      } catch (err) {
        const before = this.found.get(p.name);
        this.found.set(p.name, { name, jql, keys: before?.jql === jql ? before.keys : [], error: message(err), readAt });
      }
    }
  }

  /** Whether a refresh was skipped on the account hold: once it lifts, the app reads again. */
  heldOnAccount(): boolean {
    return this.skippedOnHold;
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
