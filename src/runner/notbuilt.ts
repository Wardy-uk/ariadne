// `ctl not-built`: merged jobs from before delivery accounting whose PR description says something was left out, so Nick can read
// them by hand. A job merged earlier is not marked Partial retroactively: this only lists. One `gh pr view --json body` per merged
// GitHub PR, a few at a time; it changes nothing and starts no step, poller or session.

import { NOT_BUILT_PHRASES, notBuiltIn } from '../core/delivery.js';
import type { Job } from '../core/job.js';
import { itemTitle } from '../core/title.js';
import type { Exec } from './exec.js';
import { prBodyOf } from './pr.js';

/** A job merged, not cancelled, handed off or answered, with a PR link: the only jobs whose PR body can say "not built". */
export const wasMerged = (job: Job): boolean => job.stage === 'done' && job.closed === null && (job.outcome ?? null) === null && job.prUrl !== null;

const AT_ONCE = 4;

/** One line per merged job whose PR body contains one of the phrases, with which; then those that couldn't be read. Never throws. */
export async function notBuiltReport(exec: Exec, jobs: Job[]): Promise<string> {
  const merged = jobs.filter(wasMerged);
  const found: string[] = [];
  const unread: string[] = [];
  for (let i = 0; i < merged.length; i += AT_ONCE) {
    await Promise.all(
      merged.slice(i, i + AT_ONCE).map(async (job) => {
        try {
          const hits = notBuiltIn(await prBodyOf(exec, undefined, job.prUrl as string));
          if (hits.length > 0) found.push(`${job.id}  ${itemTitle(job)}  ${job.prUrl}  says: ${hits.map((h) => `"${h}"`).join(', ')}`);
        } catch (err) {
          unread.push(`${job.id}  ${job.prUrl}  not read: ${(err instanceof Error ? err.message : String(err)).split('\n')[0]}`);
        }
      }),
    );
  }
  const phrases = NOT_BUILT_PHRASES.map((p) => `"${p}"`).join(', ');
  const head = `${merged.length} merged ${merged.length === 1 ? 'job' : 'jobs'} with a PR; ${found.length} with ${phrases} in the description. Read them by hand: none is marked Partial.`;
  return [head, ...found.sort(), ...(unread.length > 0 ? ['', `${unread.length} could not be read:`, ...unread.sort()] : [])].join('\n');
}
