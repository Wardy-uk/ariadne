// Jira work items as Add a job's From Jira tab lists them, and the planned job a ticked one becomes. Pure: twg's JSON
// in, rows and drafts out. The reads themselves are src/runner/workitems.ts's, and nothing here or there writes Jira.

import { FEEDBACK_SEARCH, type Moscow, WORK_ITEM_KEY, isMoscow, moscowFromPriority } from './project.js';

/** A linked work item: how it is linked ("blocks", "is cloned by"), its key, and its summary and status as twg gives them. */
export interface WorkItemLink {
  type: string;
  key: string;
  summary: string;
  status: string;
}

/** One row of the From Jira list: enough to see what it is, and whether it is part of something bigger (ND-615). */
export interface WorkItemRow {
  key: string;
  summary: string;
  status: string;
  /** Blocker, Critical, Major, Normal or Minor; null when unset. */
  priority: string | null;
  /** Its parent or epic, when it has one. */
  parent: { key: string; summary: string; type: string | null } | null;
  links: WorkItemLink[];
}

/** A ticked work item read in full, once, to become a planned job. */
export interface WorkItemFull {
  key: string;
  summary: string;
  priority: string | null;
  /** Its description as plain text (ADF flattened); empty when it has none. */
  description: string;
  /** Its acceptance criteria as plain text, or null when it has none. */
  acceptance: string | null;
}

/** What From Jira searches by: pasted keys, the saved search "Feedback for me", or a JQL Nick typed. */
export type WorkItemQuery = { keys: string } | { feedback: true } | { jql: string };

/** How many keys one paste may hold, and how many rows a search reads. */
export const WORK_ITEMS_MAX = 50;

/** The keys in a paste (commas, spaces or new lines between), upper-cased and once each, or why not. */
export function parseKeys(text: string): string[] | string {
  const words = text.split(/[\s,;]+/).map((w) => w.trim()).filter(Boolean);
  if (words.length === 0) return 'Paste one or more work item keys, like ND-123.';
  const keys: string[] = [];
  for (const w of words) {
    const key = w.toUpperCase();
    if (!WORK_ITEM_KEY.test(key)) return `'${w}' isn't a work item key, like ND-123`;
    if (!keys.includes(key)) keys.push(key);
  }
  if (keys.length > WORK_ITEMS_MAX) return `That's ${keys.length} keys: ${WORK_ITEMS_MAX} at most at a time.`;
  return keys;
}

/** `key in (ND-1, ND-2)`, from keys already checked by `parseKeys`. */
export function keysJql(keys: string[]): string {
  return `key in (${keys.join(', ')})`;
}

/** The JQL a query runs, or why it can't run (a bad key, an empty JQL). Never reaches twg with a bad key. */
export function queryJql(query: WorkItemQuery): string | { refused: string } {
  if ('feedback' in query) return FEEDBACK_SEARCH.jql;
  if ('keys' in query) {
    const keys = parseKeys(query.keys);
    return typeof keys === 'string' ? { refused: keys } : keysJql(keys);
  }
  const jql = query.jql.trim();
  return jql ? jql : { refused: 'Type the JQL to search with.' };
}

/** A query the window sent, checked: one of the three shapes, or null. */
export function parseQuery(v: unknown): WorkItemQuery | null {
  if (typeof v !== 'object' || v === null) return null;
  const q = v as Record<string, unknown>;
  if (q.feedback === true) return { feedback: true };
  if (typeof q.keys === 'string') return { keys: q.keys };
  if (typeof q.jql === 'string') return { jql: q.jql };
  return null;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
/** A field twg gives either flattened on the issue or under `fields`, as the REST API does. */
const field = (issue: Record<string, unknown>, name: string): unknown => (name in issue ? issue[name] : isObj(issue.fields) ? issue.fields[name] : undefined);
const nameOf = (v: unknown): string => (isObj(v) ? str(v.name) : '');

/** A priority's name; Jira here has one named "Unset", which means none. */
function priorityOf(v: unknown): string | null {
  const name = nameOf(v);
  return name && name !== 'Unset' ? name : null;
}

/** One issue of a `twg jira workitem query` or `get`, as a row. */
export function workItemRowOf(raw: unknown): WorkItemRow {
  const issue = isObj(raw) ? raw : {};
  const parentRaw = field(issue, 'parent');
  const parent = isObj(parentRaw) && str(parentRaw.key)
    ? {
        key: str(parentRaw.key),
        summary: str(field(parentRaw, 'summary')),
        type: nameOf(field(parentRaw, 'issuetype')) || null,
      }
    : null;
  const links: WorkItemLink[] = [];
  const linksRaw = field(issue, 'issuelinks');
  for (const l of Array.isArray(linksRaw) ? linksRaw : []) {
    if (!isObj(l)) continue;
    const outward = isObj(l.outwardIssue);
    const other = outward ? l.outwardIssue : l.inwardIssue;
    if (!isObj(other) || !str(other.key)) continue;
    const type = isObj(l.type) ? str(outward ? l.type.outward : l.type.inward) || str(l.type.name) : '';
    links.push({ type: type || 'linked to', key: str(other.key), summary: str(field(other, 'summary')), status: nameOf(field(other, 'status')) });
  }
  return {
    key: str(issue.key),
    summary: str(field(issue, 'summary')),
    status: nameOf(field(issue, 'status')),
    priority: priorityOf(field(issue, 'priority')),
    parent,
    links,
  };
}

/** One issue of `twg jira workitem get` with its description and acceptance criteria (`acceptanceField`). */
export function workItemFullOf(raw: unknown, acceptanceField: string): WorkItemFull {
  const issue = isObj(raw) ? raw : {};
  const acceptance = adfText(field(issue, acceptanceField));
  return {
    key: str(issue.key),
    summary: str(field(issue, 'summary')).trim(),
    priority: priorityOf(field(issue, 'priority')),
    description: adfText(field(issue, 'description')),
    acceptance: acceptance ? acceptance : null,
  };
}

/**
 * Jira's rich text as plain text: a string is kept as it is; Atlassian Document Format is flattened, each paragraph,
 * heading or list item on its own line ("- " or "1. " before an item), a hard break a new line. Trimmed; empty for none.
 */
export function adfText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (!isObj(value)) return '';
  const lines: string[] = [];
  const kids = (n: Record<string, unknown>): Record<string, unknown>[] => (Array.isArray(n.content) ? n.content.filter(isObj) : []);
  const inline = (n: Record<string, unknown>): string => {
    switch (n.type) {
      case 'text':
        return str(n.text);
      case 'hardBreak':
        return '\n';
      case 'mention':
      case 'emoji':
        return isObj(n.attrs) ? str(n.attrs.text) || str(n.attrs.shortName) : '';
      case 'inlineCard':
        return isObj(n.attrs) ? str(n.attrs.url) : '';
      default:
        return kids(n).map(inline).join('');
    }
  };
  const block = (n: Record<string, unknown>, prefix: string): void => {
    switch (n.type) {
      case 'paragraph':
      case 'heading':
      case 'codeBlock':
        lines.push(prefix + inline(n));
        return;
      case 'rule':
        lines.push('---');
        return;
      case 'bulletList':
        for (const item of kids(n)) block(item, `${prefix}- `);
        return;
      case 'orderedList':
        kids(n).forEach((item, i) => block(item, `${prefix}${i + 1}. `));
        return;
      case 'listItem':
        kids(n).forEach((c, i) => block(c, i === 0 ? prefix : ' '.repeat(prefix.length)));
        return;
      default: {
        const children = kids(n);
        if (children.length === 0) {
          const text = inline(n);
          if (text) lines.push(prefix + text);
        }
        for (const c of children) block(c, prefix);
      }
    }
  };
  block(value, '');
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** A planned job before it has an id: what Add a job sends, by hand or from a ticked work item. */
export interface PlannedDraft {
  request: string;
  repo: string;
  doneWhen: string;
  moscow: Moscow;
  dependsOn: string[];
  /** The work item it is, for one from Jira. */
  ticket?: string;
  /** Add it as a further part of a ticket the project already holds (see project.ts `partAsk`). Only where true. */
  part?: boolean;
  /** The NEURO task it was added from (the phone's add-job); `addPlanned` checks and keeps it (`neuroTaskOf`). */
  neuroTask?: { id: string; title: string };
}

/**
 * The planned job a ticked work item starts as: its request the summary, a blank line, then the description (the
 * summary alone with none); done when its acceptance criteria, or empty for Nick to write; its band from its priority.
 * The repo and dependencies are the form's.
 */
export function plannedDraftOf(item: WorkItemFull, repo = '', dependsOn: string[] = []): PlannedDraft {
  const description = item.description.trim();
  return {
    request: description ? `${item.summary}\n\n${description}` : item.summary,
    repo,
    doneWhen: item.acceptance ?? '',
    moscow: moscowFromPriority(item.priority),
    dependsOn,
    ticket: item.key.toUpperCase(),
  };
}

/**
 * Drafts the window sent, checked for shape only (texts, a rating, a list of ids, an optional ticket): the rules are
 * `addPlanned`'s. Null if any isn't a draft.
 */
export function parseDrafts(v: unknown): PlannedDraft[] | null {
  if (!Array.isArray(v)) return null;
  const out: PlannedDraft[] = [];
  for (const d of v) {
    if (!isObj(d)) return null;
    if (typeof d.request !== 'string' || typeof d.repo !== 'string' || typeof d.doneWhen !== 'string' || !isMoscow(d.moscow)) return null;
    const deps = d.dependsOn ?? [];
    if (!Array.isArray(deps) || !deps.every((x) => typeof x === 'string')) return null;
    if (d.ticket !== undefined && typeof d.ticket !== 'string') return null;
    if (d.part !== undefined && typeof d.part !== 'boolean') return null;
    out.push({
      request: d.request,
      repo: d.repo,
      doneWhen: d.doneWhen,
      moscow: d.moscow,
      dependsOn: deps as string[],
      ...(typeof d.ticket === 'string' ? { ticket: d.ticket } : {}),
      ...(d.part === true ? { part: true } : {}),
    });
  }
  return out;
}

/** "Part of ND-600 · Export rework (Epic)", or null with no parent. */
export function parentLine(row: Pick<WorkItemRow, 'parent'>): string | null {
  const p = row.parent;
  if (!p) return null;
  return `Part of ${p.key}${p.summary ? ` · ${p.summary}` : ''}${p.type ? ` (${p.type})` : ''}`;
}

/** "Linked: blocks ND-610 (In Progress), is cloned by NT-1234", or null with none. */
export function linksLine(row: Pick<WorkItemRow, 'links'>): string | null {
  if (row.links.length === 0) return null;
  return `Linked: ${row.links.map((l) => `${l.type} ${l.key}${l.status ? ` (${l.status})` : ''}`).join(', ')}`;
}
