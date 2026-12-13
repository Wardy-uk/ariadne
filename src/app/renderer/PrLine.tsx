// The job screen's PR line, in its own file so a test can render it without the whole job screen.

import { useState } from 'react';
import type { Job } from '../../core/job.js';
import type { Answer } from '../api.js';
import { prLinkLabel, prViewOf } from '../board.js';
import { MergeControl } from './MergeControl.js';
import { useHostWindow } from './apiContext.js';

/**
 * The PR link and what can be done with it: "It is merged", or, while it conflicts with its trunk, the files and Bring
 * up to date. Leave it as it was undoes a Bring up to date that asked or stopped. Each says why if the app refuses it.
 *
 * The link and It is merged share one wrapping row (`.pr-line`), and the link breaks a long URL inside its own box
 * (`.pr-link`): a URL has no break points, so as a plain inline button it spilled under It is merged.
 */
export function PrLine({ job }: { job: Job }) {
  const window = useHostWindow();
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const view = prViewOf(job);
  const answer = async (a: Answer): Promise<void> => {
    setBusy(true);
    setSaid(await window.workLoop.answer(job.id, a));
    setBusy(false);
  };
  return (
    <>
      <p className="pr-line">
        <span>{prLinkLabel(job.prUrl)}</span>
        <button type="button" className="link pr-link" onClick={() => void window.workLoop.openPr(job.prUrl ?? '')}>
          {job.prUrl}
        </button>
        {view.merged && (
          <button type="button" disabled={busy} onClick={() => void answer({ type: 'PrMerged' })}>
            It is merged
          </button>
        )}
      </p>
      {/* Merge on its own row; Bring up to date is in the conflict section below, so not beside it here. */}
      {view.merge && <MergeControl job={job} />}
      {view.conflict && (
        <section className="wait stopped" aria-label="The PR conflicts">
          <h3>Conflicts with {view.conflict.trunk}</h3>
          {view.conflict.files.length > 0 ? (
            <ul className="activity">
              {view.conflict.files.map((f) => (
                <li key={f}>{f}</li>
              ))}
            </ul>
          ) : (
            <p className="meta">The host says it conflicts; the app couldn't list the files.</p>
          )}
          <p>
            Bring up to date merges {view.conflict.trunk} into the job's branch, settles the conflicts, runs the checks and
            pushes the branch. It asks you if it can't settle one, and pushes nothing then.
          </p>
          <div className="actions">
            <button type="button" className="primary" disabled={busy} onClick={() => void answer({ type: 'BringUpToDate' })}>
              Bring up to date
            </button>
          </div>
        </section>
      )}
      {view.leaveUpdate && (
        <div className="actions">
          <button type="button" disabled={busy} onClick={() => void answer({ type: 'LeaveUpdate' })}>
            Leave it as it was
          </button>
          <span className="meta">Undoes the merge in the worktree. Nothing is pushed; the PR stays as it is.</span>
        </div>
      )}
      {said && <p className="error">{said}</p>}
    </>
  );
}
