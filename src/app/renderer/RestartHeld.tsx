// A held restart: ARIADNE's restart-self waiting for other jobs' steps to end, with no queued job starting meanwhile.
// It says what it waits for (each step, linked to its job, and how long it has run), how long it has waited, and
// offers Not now and Restart now. The same block sits in the job's Deploy section and in Waiting on you.

import { useState } from 'react';
import type { Job } from '../../core/job.js';
import { type HeldRestart, formatDuration, restartNowLabel, restartNowQuestion } from '../board.js';
import { useApi } from './apiContext.js';

export function RestartHeld({
  job,
  held,
  offerNow,
  open,
}: {
  /** The job whose deploy holds the restart. */
  job: Job;
  held: HeldRestart;
  /** Offer Restart now: always on the job screen, from 15 minutes on in Waiting on you (`held.offerNow`). */
  offerNow: boolean;
  /** Opens a job's screen: each step it waits on links to its job. */
  open?: (jobId: string) => void;
}) {
  const api = useApi();
  const [asking, setAsking] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const act = async (call: () => Promise<string | null>): Promise<void> => {
    setBusy(true);
    setSaid(null);
    const why = await call();
    setBusy(false);
    setAsking(null);
    if (why) setSaid(why);
  };
  const restartNow = api.restartNow?.bind(api);
  return (
    <div className="restart-held">
      <p>
        Held for {formatDuration(held.waitedMs)}: no queued job starts until it restarts. Waiting for {held.steps.length === 1 ? 'this step' : 'these steps'} to
        finish:
      </p>
      <ul className="activity held-steps">
        {held.steps.map((s) => (
          <li key={s.jobId}>
            {open ? (
              <button type="button" className="link" title={`Job ${s.jobId}`} onClick={() => open(s.jobId)}>
                {s.title}
              </button>
            ) : (
              <span title={`Job ${s.jobId}`}>{s.title}</span>
            )}{' '}
            · {s.step} · {formatDuration(s.runMs)}
          </li>
        ))}
      </ul>
      {asking ? (
        <div className="ask" role="group" aria-label={asking}>
          <strong>{asking}</strong>
          <div className="actions">
            <button type="button" className="primary" disabled={busy || !restartNow} onClick={() => restartNow && void act(() => restartNow(job.id))}>
              Yes, restart now
            </button>
            <button type="button" disabled={busy} onClick={() => setAsking(null)}>
              No
            </button>
          </div>
        </div>
      ) : (
        <div className="actions">
          {offerNow && restartNow && held.steps.length > 0 && (
            <button
              type="button"
              disabled={busy || held.blocked !== null}
              title={held.blocked ?? undefined}
              onClick={() => setAsking(restartNowQuestion(held.steps))}
            >
              {restartNowLabel(held.steps.length)}
            </button>
          )}
          <button type="button" disabled={busy} onClick={() => void act(() => api.answer(job.id, { type: 'DeployAnswered', choice: 'not-now' }))}>
            Not now
          </button>
        </div>
      )}
      {offerNow && held.blocked && <p className="muted small">{held.blocked}.</p>}
      {said && <p className="error">{said}</p>}
    </div>
  );
}
