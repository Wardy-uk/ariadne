// Add a job's form, pure: what the By hand and From Jira tabs show and send. The rules a job must pass are the main
// process's (`addPlanned`): the form only fills in the draft, shows the id it will take, and greys out a work item
// that is already in a project. Type-only and core imports, so the window bundles it.

import {
  FEEDBACK_SEARCH,
  MOSCOW_LABEL,
  type Moscow,
  type PlanShape,
  type ProjectView,
  type SavedSearch,
  type TicketHolder,
  currentPhase,
  nextPlannedId,
  ticketHome,
  ticketPartIds,
} from '../core/project.js';
import { plannedTitle } from '../core/title.js';
import type { PlannedDraft, WorkItemQuery, WorkItemRow } from '../core/workitem.js';

/** The phase list's "New phase…" choice; its name comes from the box beside it. */
export const NEW_PHASE = '\u0000new-phase';

/** Where a batch goes: a phase picked from the list, or a new one named. */
export interface PhaseChoice {
  phase: string;
  newPhase: string;
}

/** The phase to start on: the project's current phase, or a new one for a project with none. */
export function firstPhase(project: Pick<ProjectView, 'phases'>): PhaseChoice {
  const current = currentPhase(project);
  return { phase: current ? current.name : NEW_PHASE, newPhase: '' };
}

/** The phase's name as sent: the one picked, or the new one typed. */
export function phaseName(choice: PhaseChoice): string {
  return choice.phase === NEW_PHASE ? choice.newPhase.trim() : choice.phase;
}

/** "Will be D22": the id the next job in that phase takes, or empty while a new phase has no name. */
export function willBe(project: PlanShape, choice: PhaseChoice, taken: string[] = []): string {
  const name = phaseName(choice);
  return name ? nextPlannedId(project, name, taken) : '';
}

/** The ids a batch of `n` would take, in order. */
export function idsFor(project: PlanShape, choice: PhaseChoice, n: number): string[] {
  const name = phaseName(choice);
  const ids: string[] = [];
  if (!name) return ids;
  for (let i = 0; i < n; i++) ids.push(nextPlannedId(project, name, ids));
  return ids;
}

/** The project's planned jobs to depend on: id and short title, in plan order (Add a repo steps too). */
export function dependOptions(project: Pick<ProjectView, 'phases'>): { id: string; title: string }[] {
  return project.phases.flatMap((p) => p.jobs.map((j) => ({ id: j.id, title: plannedTitle(j) })));
}

/** By hand's fields. */
export interface HandFields {
  request: string;
  repo: string;
  doneWhen: string;
  moscow: Moscow;
  dependsOn: string[];
}

export const EMPTY_HAND: HandFields = { request: '', repo: '', doneWhen: '', moscow: 'should', dependsOn: [] };

/** Whether By hand's Add is on: a request, a repo, a done when and a phase. The rest is checked when it is saved. */
export function handReady(f: HandFields, choice: PhaseChoice): boolean {
  return f.request.trim() !== '' && f.repo.trim() !== '' && f.doneWhen.trim() !== '' && phaseName(choice) !== '';
}

/** By hand's draft, as sent. */
export function handDraft(f: HandFields): PlannedDraft {
  return { request: f.request.trim(), repo: f.repo, doneWhen: f.doneWhen.trim(), moscow: f.moscow, dependsOn: f.dependsOn };
}

/** What From Jira finds by. */
export type FindMode = 'keys' | 'feedback' | 'jql';

export const FIND_LABEL: Record<FindMode, string> = { keys: 'Keys', feedback: FEEDBACK_SEARCH.name, jql: 'JQL' };

/** The query Find sends. */
export function queryOf(mode: FindMode, text: string): WorkItemQuery {
  if (mode === 'feedback') return { feedback: true };
  return mode === 'keys' ? { keys: text } : { jql: text };
}

/** What "Keep this search for the project" keeps: Feedback for me, or the JQL typed under its name. Keys aren't a search. */
export function searchToKeep(mode: FindMode, jql: string, name: string): SavedSearch | null {
  if (mode === 'feedback') return FEEDBACK_SEARCH;
  if (mode === 'jql' && jql.trim()) return { name: name.trim() || 'Saved search', jql: jql.trim() };
  return null;
}

/** "In Ariadne as D22" for a work item already a planned job's ticket in any project, else null (it can be ticked). */
export function rowHome(row: Pick<WorkItemRow, 'key'>, projects: TicketHolder[]): string | null {
  const home = ticketHome(projects, row.key);
  return home ? `In ${home.project} as ${home.id}` : null;
}

/**
 * What the form offers for a work item that is already a planned job's ticket in THIS project: to add it as a further
 * part (one ticket split across repos). `n` is the part it would be, `label` the question and `firstPart` the planned id
 * where the ticket already is. Null when the ticket is in another project or in none (nothing to offer: a ticket in
 * another project stays refused, and one in none is added as an ordinary first part).
 */
export function partOffer(
  row: Pick<WorkItemRow, 'key'>,
  projects: TicketHolder[],
  projectName: string,
): { n: number; label: string; firstPart: string } | null {
  const home = ticketHome(projects, row.key);
  if (!home || home.project.toLowerCase() !== projectName.toLowerCase()) return null;
  const project = projects.find((p) => p.name === home.project);
  if (!project) return null;
  const n = ticketPartIds(project, row.key).length + 1;
  return { n, label: `Add as part ${n}?`, firstPart: home.id };
}

/** A row's priority and band to start from: "Major · Should". */
export function priorityLine(row: Pick<WorkItemRow, 'priority'>, moscow: Moscow): string {
  return `${row.priority ?? 'No priority'} · starts as ${MOSCOW_LABEL[moscow]}`;
}

/** The ticked drafts' keys that still need a done when written. */
export function missingDoneWhen(drafts: PlannedDraft[]): string[] {
  return drafts.filter((d) => !d.doneWhen.trim()).map((d) => d.ticket ?? '?');
}

/** "Add 3" / "Add 1". */
export function addLabel(n: number): string {
  return `Add ${n}`;
}
