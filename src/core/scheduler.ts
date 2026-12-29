import type { Job } from './job.js';

/** What the engine allows when its host names no number (the tests, the headless host). */
export const DEFAULT_SLOTS = 3;
/** What the desktop app allows when settings.json names none. */
export const APP_SLOTS = 5;
/** The most a settings.json `slots` may ask for: past this the machine and the API limits are the problem, not the queue. */
export const MAX_SLOTS = 12;

/**
 * Which queued jobs may start now, oldest first. Only running sessions take a slot:
 * a job waiting on Nick, stopped or at an open PR does not. A queued job that waits (a new repo's create-remote card)
 * isn't started: its repo has no remote to fetch the trunk from yet.
 */
export function jobsToStart(jobs: readonly Job[], slots: number = DEFAULT_SLOTS): Job[] {
  const busy = jobs.filter((j) => j.running).length;
  const free = Math.max(0, slots - busy);
  return jobs
    .filter((j) => j.stage === 'queued' && !j.running && j.stopped === null && j.waiting === null)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(0, free);
}
