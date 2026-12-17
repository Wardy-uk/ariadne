// Cancel asks once more, since it stops the step and removes the worktrees. On the job screen and a stopped card.

import { useState } from 'react';
import type { Job } from '../../core/job.js';
import { useApi } from './apiContext.js';

/**
 * `done` gets what to show, and whether the job was cancelled or the app refused. `before` runs first, once Nick has
 * said yes (the wrong-repo card's Forget tick takes its guess back before the job closes).
 */
export function CancelButton({ job, done, before }: { job: Job; done: (text: string, cancelled: boolean) => void; before?: (() => Promise<unknown>) | undefined }) {
  const api = useApi();
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <button type="button" onClick={() => setAsking(true)}>
        Cancel job
      </button>
    );
  }
  return (
    <span className="row">
      <span className="meta">Stop it and remove its worktrees? The record stays.</span>
      <button
        type="button"
        className="primary"
        onClick={() => {
          setAsking(false);
          void (before ? before() : Promise.resolve())
            .then(() => api.cancel(job.id))
            .then((why) => done(why ?? 'Cancelled. Its worktrees are being removed.', why === null));
        }}
      >
        Yes, cancel
      </button>
      <button type="button" onClick={() => setAsking(false)}>
        No
      </button>
    </span>
  );
}
