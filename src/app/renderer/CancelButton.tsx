// Cancel asks once more, since it stops the step and removes the worktrees. On the job screen and a stopped card.

import { useState } from 'react';
import type { Job } from '../../core/job.js';
import { useApi } from './apiContext.js';

/** `done` gets what to show, and whether the job was cancelled or the app refused. */
export function CancelButton({ job, done }: { job: Job; done: (text: string, cancelled: boolean) => void }) {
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
          void api.cancel(job.id).then((why) => done(why ?? 'Cancelled. Its worktrees are being removed.', why === null));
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
