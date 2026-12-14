// One Jira write, shown before it is made: approve it (a note as edited here) or skip it. A failed one shows why,
// to retry or skip. A note with a gap in square brackets can't be approved until Nick fills it.

import { useState } from 'react';
import { type JiraWrite, type Job, hasGap } from '../../core/job.js';
import { useAccountHold } from './accountHold.js';
import { useApi } from './apiContext.js';

export function JiraWritePanel({ job, write }: { job: Job; write: JiraWrite }) {
  const api = useApi();
  const accountHold = useAccountHold();
  const [note, setNote] = useState(write.value);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A finding's comment on an ND ticket is edited here like an internal note: the exact text, as it will be written.
  const isComment = write.kind === 'comment';
  const isNote = write.kind === 'internal-note' || isComment;
  const failed = write.state === 'failed';

  const send = async (approve: boolean): Promise<void> => {
    setBusy(true);
    setError(null);
    const why = await api.answer(
      job.id,
      approve ? { type: 'JiraWriteApproved', id: write.id, ...(isNote ? { value: note } : {}) } : { type: 'JiraWriteSkipped', id: write.id },
    );
    setBusy(false);
    if (why) setError(why);
  };

  const gap = isNote && hasGap(note);
  // twg's account isn't confirmed on Setup: a write waits (the app refuses it too); Read again only reads.
  const hold = write.kind === 'read' ? null : accountHold;
  return (
    <>
      <p>
        <strong>{write.title}</strong>
      </p>
      {failed && <pre className="quote">{write.result}</pre>}
      {isNote ? (
        <label className="field">
          <span>
            {isComment
              ? `The comment, as it will be written on ${write.ticket} (ND has no customer access)`
              : 'The internal note, as it will be written (customers never see it)'}
          </span>
          <textarea rows={5} value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
      ) : (
        write.comment && <pre className="quote">{write.comment}</pre>
      )}
      {gap && <p className="muted">Fill in the parts in square brackets first.</p>}
      {hold && <p className="error">{hold}</p>}
      <div className="actions">
        <button type="button" className="primary" disabled={busy || gap || hold !== null} onClick={() => void send(true)}>
          {failed ? 'Retry' : write.kind === 'read' ? 'Read again' : isComment ? `Post as comment on ${write.ticket}` : 'Write it'}
        </button>
        {write.kind !== 'read' && (
          <button type="button" disabled={busy} onClick={() => void send(false)}>
            Skip
          </button>
        )}
      </div>
      {error && <p className="error">{error}</p>}
    </>
  );
}
