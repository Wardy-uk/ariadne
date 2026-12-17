// A planning job from a project and a brief, and the shape every new job takes from the box. Engine code: projects.ts
// builds planning jobs with it, and the window's box (src/app/request.ts) re-exports it, so neither reaches the other.

import { randomBytes } from 'node:crypto';
import type { JobKind, Planning, RememberedProduct } from '../core/job.js';
import { shortTitle } from '../core/title.js';

export interface JobInput {
  id: string;
  request: string;
  /** The job's short title, if known when it starts: a ticket job's `<KEY> · <summary>`. Else understand sets it. */
  title: string | null;
  summary: string | null;
  kind: JobKind;
  ticketKey: string | null;
  repoPath: string;
  /** Marked hard: build and fix run on Opus, high. Left out is not hard. */
  hard?: boolean;
  /** The Remember mapping this job's start added to repos.json, if any: the wrong-repo card offers to forget it. */
  remembered?: RememberedProduct | null;
}

/**
 * A planning job for a project (New project's first phase, or Open project's next) from a brief, a full path to a file
 * (Explorer's "Copy as path" quotes it: the quotes go), with Nick's note, if any, to the planner. No repo, no ticket.
 * Returns the job, or what is missing. Whether the file is there is the app's to check.
 */
export function planPhaseJobOf(
  project: string,
  brief: string,
  note: string,
  id: () => string = () => newJobId(null),
): (JobInput & { baseBranch: string; planning: Planning }) | string {
  const name = project.trim();
  const path = brief.trim().replace(/^"(.*)"$/, '$1').trim();
  if (!name) return 'Name the project.';
  if (!path) return "Give the brief's full path: the note or file the phase is planned from.";
  if (!/^([A-Za-z]:[\\/]|\\\\|\/)/.test(path)) return `Give the brief's full path, from the drive (C:\\…): ${path} isn't one.`;
  const file = path.split(/[\\/]/).pop() ?? path;
  const words = note.trim();
  return {
    id: id(),
    request: `Plan a phase of ${name} from ${path}${words ? `\n\nNick's note: ${words}` : ''}`,
    title: shortTitle(`Plan ${name}: ${file.replace(/\.md$/i, '')}`),
    summary: null,
    kind: 'plan-phase',
    ticketKey: null,
    repoPath: '',
    baseBranch: '',
    planning: { project: name, brief: path },
  };
}

/** Letters, digits and - only: the id goes into a branch name, a URL and a hook command. */
export function newJobId(ticketKey: string | null): string {
  return `${(ticketKey ?? 'job').toLowerCase()}-${randomBytes(3).toString('hex')}`;
}
