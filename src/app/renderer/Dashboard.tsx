// What's happening: each running step with its last sign of life and latest tool calls, and what finished today.
// Read-only: a job's title opens its job screen, nothing else acts.

import { useEffect, useState } from 'react';
import type { Job } from '../../core/job.js';
import type { DashboardData } from '../api.js';
import { formatDuration } from '../board.js';
import { dashboardOf, localMidnight } from '../dashboard.js';
import { JobId } from './JobId.js';
import { useApi } from './apiContext.js';

export function Dashboard({ jobs, version, now, open }: { jobs: Job[]; version: number; now: number; open: (jobId: string) => void }) {
  const api = useApi();
  const [data, setData] = useState<DashboardData | null>(null);
  const dayStart = localMidnight(now);

  // Read again on every change the app sends (a tool call, a step ending), and when the day turns.
  useEffect(() => {
    let current = true;
    void api.dashboard(new Date(dayStart).toISOString()).then((d) => {
      if (current) setData(d);
    });
    return () => {
      current = false;
    };
  }, [version, dayStart]);

  if (!data) return <p className="page">Loading…</p>;
  const view = dashboardOf({ jobs, runs: data.runs, activity: data.activity, now, dayStart });
  const { today } = view;

  return (
    <main className="page happening">
      <section aria-labelledby="running-h">
        <h2 id="running-h">Running now</h2>
        {view.runningNote !== null ? (
          <p className="notice muted">{view.runningNote}</p>
        ) : (
          <ul className="running-list">
            {view.running.map((r) => (
              <li key={r.id} className="running-row panel">
                <div className="running-head">
                  <button type="button" className="link" onClick={() => open(r.id)}>
                    {r.title}
                  </button>
                  <JobId id={r.id} />
                  <span className="grow" />
                  <span className="meta">
                    {r.step} · {r.paused ? 'paused on an approval' : 'running'}
                    {r.runMs !== null && ` ${formatDuration(r.runMs)}`}
                  </span>
                </div>
                <p className={r.quietMs !== null ? 'life quiet' : r.paused ? 'life paused' : 'life'}>{r.life}</p>
                {r.calls.length > 0 && (
                  <ol className="calls">
                    {r.calls.map((c, i) => (
                      <li key={`${i}-${c.text}`}>
                        <time>{formatDuration(c.agoMs)}</time>
                        <code>{c.text}</code>
                      </li>
                    ))}
                  </ol>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="today-h">
        <h2 id="today-h">Today</h2>
        <p>
          {count(today.stepsFinished, 'step finished', 'steps finished')} · {count(today.prsOpened, 'PR opened', 'PRs opened')} ·{' '}
          {count(today.jobsDone, 'job done', 'jobs done')}
        </p>
        {today.runs.length === 0 ? (
          <p className="muted">No step has ended today.</p>
        ) : (
          <table className="today">
            <tbody>
              {today.runs.map((r) => (
                <tr key={r.runId}>
                  <td className="muted">{new Date(r.endedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</td>
                  <td>
                    <button type="button" className="link" onClick={() => open(r.jobId)}>
                      {r.title}
                    </button>
                  </td>
                  <td>{r.step}</td>
                  <td className={r.outcome === 'finished' ? '' : 'hot'}>{r.outcome}</td>
                  <td className="muted">{formatDuration(r.ms)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}
