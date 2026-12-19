// A job's short title and one-line summary: what the card, the Waiting on you strip, the job screen's heading and
// notifications show instead of the whole request. Pure.

import type { Job } from './job.js';
import { type PartOf, partLabel } from './project.js';

/** A title is always under 60 characters. */
export const TITLE_MAX = 59;
/** A summary is one line, and not a paragraph. */
export const SUMMARY_MAX = 160;

/**
 * The text's first non-empty line, whitespace collapsed, cut at a word boundary to at most `max` characters with `…`.
 * A single word longer than `max` is cut where it must be.
 */
export function cutToLine(text: string, max: number): string {
  const line = (text.split(/\r?\n/).find((l) => l.trim() !== '') ?? '').replace(/\s+/g, ' ').trim();
  if (line.length <= max) return line;
  const room = line.slice(0, max - 1);
  // `room` ends on a whole word when the character after it is a space; otherwise drop the part-word.
  const space = line[max - 1] === ' ' ? room.length : room.lastIndexOf(' ');
  const cut = space > 0 ? room.slice(0, space) : room;
  return `${cut.replace(/[\s,;:.·–—-]+$/, '')}…`;
}

/** A title from free text: under 60 characters, never cut mid-word. */
export function shortTitle(text: string): string {
  return cutToLine(text, TITLE_MAX);
}

/** A ticket job's title: `<KEY> · <the ticket's summary>`, under 60 characters; the key alone with no summary. */
export function ticketTitle(key: string, summary: string | null | undefined): string {
  const s = (summary ?? '').replace(/\s+/g, ' ').trim();
  return s ? shortTitle(`${key} · ${s}`) : key;
}

/** A one-line summary. */
export function oneLine(text: string): string {
  return cutToLine(text, SUMMARY_MAX);
}

/**
 * What a job is called everywhere but its job screen's Request panel. A job stored before titles existed (or started
 * from `ctl`) has none: its request, cut down, with a ticket job's key in front unless the request starts with it.
 */
export function displayTitle(job: Pick<Job, 'request' | 'ticketKey'> & { title?: string | null }): string {
  if (job.title) return job.title;
  const request = job.request.trim();
  if (job.ticketKey && !request.toUpperCase().startsWith(job.ticketKey.toUpperCase())) return ticketTitle(job.ticketKey, request);
  return shortTitle(request);
}

/**
 * A job's title as the window and the desktop notifications show it: a job started from a project's planned job (`project`)
 * has that item's id in front, "D11 · Held restart: show what it waits on", so Waiting on you says which project item a
 * card belongs to. Any other job is `displayTitle` alone.
 */
export function itemTitle(job: Pick<Job, 'request' | 'ticketKey'> & { title?: string | null; project?: { plannedId: string } | null }): string {
  const title = displayTitle(job);
  return job.project ? `${job.project.plannedId} · ${title}` : title;
}

/**
 * A planned job's title, where the main screen's project line and the project screen name it: `Add <repo>` for an
 * Add a repo step, else its request cut as a job with no title is (`displayTitle`'s rule). The full request stays
 * behind a click.
 */
export function plannedTitle(planned: {
  request: string;
  repo: string;
  kind?: 'job' | 'add-repo';
  ticket?: string | undefined;
  part?: PartOf | undefined;
}): string {
  if (planned.kind === 'add-repo') return `Add ${planned.repo}`;
  // A part of a ticket opens with its label, "ND-123, part 1 of 2 · <the request's first line>".
  if (planned.ticket !== undefined && planned.part) {
    const firstLine = planned.request.split(/\r?\n/).find((l) => l.trim() !== '') ?? '';
    return ticketTitle(partLabel(planned.ticket, planned.part), firstLine);
  }
  return shortTitle(planned.request);
}

/**
 * A planned job's summary line on the project screen: `Add <repo>` for an Add a repo step, else the request's first line,
 * whitespace collapsed and not cut. The window cuts it to the width the row has, so it fills the space beside the buttons.
 */
export function plannedLine(planned: { request: string; repo: string; kind?: 'job' | 'add-repo' | undefined }): string {
  if (planned.kind === 'add-repo') return `Add ${planned.repo}`;
  return (planned.request.split(/\r?\n/).find((l) => l.trim() !== '') ?? '').replace(/\s+/g, ' ').trim();
}

/** The job's one-line summary, or null until it has one. */
export function displaySummary(job: { summary?: string | null }): string | null {
  return job.summary ?? null;
}
