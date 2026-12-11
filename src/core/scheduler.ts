import type { Job } from './job.js';

export const DEFAULT_SLOTS = 3;

/**
 * Which queued jobs may start now, oldest first. Only running sessions take a slot:
 * a job waiting on Nick, stopped or at an open PR does not.
 */
export function jobsToStart(jobs: readonly Job[], slots: number = DEFAULT_SLOTS): Job[] {
  const busy = jobs.filter((j) => j.running).length;
  const free = Math.max(0, slots - busy);
  return jobs
    .filter((j) => j.stage === 'queued' && !j.running && j.stopped === null)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(0, free);
}
