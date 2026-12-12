// Clear takes a done job off the board: its worktrees are removed and its record stays. A job whose PR the app's record
// says is still open asks first; the machine refuses it with the same question unless the answer was yes.

import { useState } from 'react';
import type { Job } from '../../core/job.js';
import { PR_OPEN_QUESTION } from '../../core/machine.js';
import { jobTitle } from '../board.js';

/** Clear under one Done card. */
export function ClearButton({ jobId, prOpen }: { jobId: string; prOpen: boolean }) {
  const [asking, setAsking] = useState(false);
  const [why, setWhy] = useState<string | null>(null);

  const clear = async (anyway: boolean): Promise<void> => {
    setAsking(false);
    const refused = await window.workLoop.answer(jobId, { type: 'Clear', anyway });
    // The app's record may know of an open PR the window didn't have yet: ask then.
    if (refused === PR_OPEN_QUESTION) setAsking(true);
    else setWhy(refused);
  };

  if (asking) {
    return (
      <span className="row clear-ask">
        <span className="meta">{PR_OPEN_QUESTION}</span>
        <button type="button" className="primary small" onClick={() => void clear(true)}>
          Yes, clear
        </button>
        <button type="button" className="small" onClick={() => setAsking(false)}>
          No
        </button>
      </span>
    );
  }
  return (
    <>
      <button type="button" className="small clear" onClick={() => (prOpen ? setAsking(true) : void clear(false))}>
        Clear
      </button>
      {why && <span className="error small">{why}</span>}
    </>
  );
}

/**
 * Clear all done, at the top of the Done column: clears every done job it can, then asks about each one whose PR is
 * still open, and says which it couldn't clear and why.
 */
export function ClearAllDone({ jobs }: { jobs: Job[] }) {
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<Job[]>([]);
  const [refusals, setRefusals] = useState<string[]>([]);
  const done = jobs.filter((j) => j.stage === 'done' && j.cleared === null);

  const clearAll = async (): Promise<void> => {
    setBusy(true);
    setRefusals([]);
    const open: Job[] = [];
    const refused: string[] = [];
    for (const job of done) {
      const why = await window.workLoop.answer(job.id, { type: 'Clear' });
      if (why === PR_OPEN_QUESTION) open.push(job);
      else if (why !== null) refused.push(`${jobTitle(job)}: ${why}`);
    }
    setAsking(open);
    setRefusals(refused);
    setBusy(false);
  };

  const answer = async (job: Job, yes: boolean): Promise<void> => {
    setAsking((list) => list.filter((j) => j.id !== job.id));
    if (!yes) return;
    const why = await window.workLoop.answer(job.id, { type: 'Clear', anyway: true });
    if (why !== null) setRefusals((list) => [...list, `${jobTitle(job)}: ${why}`]);
  };

  return (
    <div className="clear-all">
      {done.length > 0 && (
        <button type="button" className="small" disabled={busy} onClick={() => void clearAll()}>
          Clear all done
        </button>
      )}
      {asking.map((job) => (
        <div key={job.id} className="clear-ask">
          <span className="meta">
            {jobTitle(job)}: {PR_OPEN_QUESTION}
          </span>
          <span className="row">
            <button type="button" className="primary small" onClick={() => void answer(job, true)}>
              Yes, clear
            </button>
            <button type="button" className="small" onClick={() => void answer(job, false)}>
              No
            </button>
          </span>
        </div>
      ))}
      {refusals.length > 0 && (
        <div className="clear-ask">
          <span className="error small">Not cleared:</span>
          {refusals.map((r) => (
            <span key={r} className="meta">
              {r}
            </span>
          ))}
          <button type="button" className="small" onClick={() => setRefusals([])}>
            OK
          </button>
        </div>
      )}
    </div>
  );
}
