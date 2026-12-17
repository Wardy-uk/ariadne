// One Jira write, shown before it is made: approve it (a note as edited here) or skip it. A failed one shows why,
// to retry or skip. A note with a gap in square brackets can't be approved until Nick fills it.

import { useEffect, useState } from 'react';
import { type JiraWrite, type Job, canRevise, draftsOf, hasGap, reviseErrorOf, revisingOf } from '../../core/job.js';
import { useAccountHold } from './accountHold.js';
import { useApi } from './apiContext.js';

/**
 * The follow-up as the machine takes it. `note` is the box as it is now, so a revision starts from Nick's own edits and
 * not from `write.value`. (Static rendering can't click, so the tests check this.)
 */
export function reviseAnswer(write: Pick<JiraWrite, 'id'>, note: string, instruction: string) {
  return { type: 'JiraWriteRevise', id: write.id, text: note, instruction } as const;
}

export function JiraWritePanel({ job, write }: { job: Job; write: JiraWrite }) {
  const api = useApi();
  const accountHold = useAccountHold();
  const [note, setNote] = useState(write.value);
  const [instruction, setInstruction] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A finding's comment on an ND ticket is edited here like an internal note: the exact text, as it will be written.
  const isComment = write.kind === 'comment';
  const isNote = write.kind === 'internal-note' || isComment;
  const failed = write.state === 'failed';
  const revising = revisingOf(write);
  const reviseError = reviseErrorOf(write);
  const drafts = draftsOf(write);

  // A revision replaced the draft: the box takes the new text and the follow-up is done with. A failure changes neither.
  useEffect(() => {
    setNote(write.value);
    setInstruction('');
  }, [write.value]);

  const revise = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    const why = await api.answer(job.id, reviseAnswer(write, note, instruction));
    setBusy(false);
    if (why) setError(why);
  };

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
          <textarea rows={5} value={note} readOnly={revising} onChange={(e) => setNote(e.target.value)} />
        </label>
      ) : (
        write.comment && <pre className="quote">{write.comment}</pre>
      )}
      {canRevise(write) && (
        <div className="follow-up">
          <label className="field">
            <span>Follow-up for Claude</span>
            <textarea
              rows={2}
              className="follow-up-text"
              placeholder="Say what to change, for example: shorter, or say this is a data check"
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
            />
          </label>
          <div className="actions">
            <button type="button" className="ask-claude" disabled={busy || revising || instruction.trim() === ''} onClick={() => void revise()}>
              Ask Claude
            </button>
          </div>
          {revising && <p className="muted">Claude is revising the draft…</p>}
          {reviseError && <p className="error follow-up-error">{reviseError}</p>}
          {drafts.length > 0 && (
            <details className="earlier-drafts">
              <summary>Earlier drafts ({drafts.length})</summary>
              {[...drafts].reverse().map((d, i) => (
                <pre className="quote" key={i}>
                  {d}
                </pre>
              ))}
            </details>
          )}
        </div>
      )}
      {gap && <p className="muted">Fill in the parts in square brackets first.</p>}
      {hold && <p className="error">{hold}</p>}
      <div className="actions">
        <button type="button" className="primary" disabled={busy || revising || gap || hold !== null} onClick={() => void send(true)}>
          {failed ? 'Retry' : write.kind === 'read' ? 'Read again' : isComment ? `Post as comment on ${write.ticket}` : 'Write it'}
        </button>
        {write.kind !== 'read' && (
          <button type="button" disabled={busy || revising} onClick={() => void send(false)}>
            Skip
          </button>
        )}
      </div>
      {error && <p className="error">{error}</p>}
    </>
  );
}
