// The header's Feedback form: what happened and what you expected, a type, and (if ticked) the screenshot the app took
// as the button was pressed. Send raises it in Jira at once, with no card; the form then says the key, or why it is
// kept for ARIADNE to send later. The version, the copy and the screen are added by the app, not typed.

import { useEffect, useState } from 'react';
import type { FeedbackShot, WorkLoopApi } from '../api.js';
import { FEEDBACK_TYPES, FEEDBACK_TYPE_LABEL, type FeedbackScreen, type FeedbackType, type ReviewItem } from '../../core/feedback.js';
import { useApi } from './apiContext.js';

/**
 * "Review friction notes (N)" beside the board's feedback line, and the panel it opens. Shown only with notes to review
 * and a host that has the review calls (NEURO's has none).
 */
export function FeedbackReviewButton({ count }: { count: number | undefined }) {
  const api = useApi();
  const [open, setOpen] = useState(false);
  if (!api.feedbackReview || !api.feedbackApprove || !api.feedbackDiscard) return null;
  const show = !!count && count > 0;
  // An open panel stays open as its notes are sent (the count falling to 0 must not close it on their results).
  if (!show && !open) return null;
  return (
    <>
      {show && (
        <button type="button" onClick={() => setOpen(true)}>
          Review friction notes ({count})
        </button>
      )}
      {open && <FeedbackReview close={() => setOpen(false)} />}
    </>
  );
}

type Say = { ok: boolean; text: string };
type ReviewCall = 'feedbackApprove' | 'feedbackDiscard';

/** One Send or Discard on a note, by its id: the host's line, or why the call itself failed. Never throws. */
export async function reviewCall(api: WorkLoopApi, id: number, call: ReviewCall): Promise<Say> {
  const fn = api[call];
  if (!fn) return { ok: false, text: 'this host cannot review notes' };
  try {
    return await fn.call(api, id);
  } catch (err) {
    return { ok: false, text: err instanceof Error ? err.message : String(err) };
  }
}

/** Send all: approves the notes one after another (each waits for the one before), telling `record` what each came to. */
export async function approveAll(api: WorkLoopApi, ids: number[], record: (id: number, say: Say) => void): Promise<void> {
  for (const id of ids) record(id, await reviewCall(api, id, 'feedbackApprove'));
}

/**
 * The agents' friction notes held for review: each as the exact text that would be posted. Send approves a note and
 * sends it (the daily cap still applies: a note it holds waits for tomorrow); Discard sets it aside for good. Send all
 * approves every note still listed. `initial` is for drawing: the notes, with none read.
 */
export function FeedbackReview({ close, initial }: { close: () => void; initial?: ReviewItem[] }) {
  const api = useApi();
  const [notes, setNotes] = useState<ReviewItem[] | null>(initial ?? null);
  // What each note came to, by id: once a note has one, it is settled and its buttons go.
  const [said, setSaid] = useState<Record<number, Say>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initial) return;
    let live = true;
    api.feedbackReview?.().then(
      (list) => live && setNotes(list),
      (err: unknown) => live && setError(err instanceof Error ? err.message : String(err)),
    );
    return () => {
      live = false;
    };
  }, [api, initial]);

  const record = (id: number, say: Say): void => setSaid((s) => ({ ...s, [id]: say }));
  const one = async (id: number, call: ReviewCall): Promise<void> => {
    setBusy(true);
    record(id, await reviewCall(api, id, call));
    setBusy(false);
  };
  const left = (notes ?? []).filter((n) => said[n.id] === undefined);
  const all = async (): Promise<void> => {
    setBusy(true);
    await approveAll(api, left.map((n) => n.id), record);
    setBusy(false);
  };

  return (
    <div className="feedback-back" role="presentation" onClick={(e) => e.target === e.currentTarget && close()}>
      <div className="feedback-form" role="dialog" aria-label="Review friction notes">
        <h3>Review friction notes</h3>
        <p className="muted">
          These are what each job's steps said got in their way. Nothing here is sent until you press Send. A note is posted exactly as shown; no more than
          10 go to Jira a day, and Send on the rest keeps them for tomorrow.
        </p>
        {error && <p className="error">{error}</p>}
        {notes === null && !error && <p className="muted">Reading the notes…</p>}
        {notes !== null && notes.length === 0 && <p className="muted">No friction notes to review.</p>}
        {notes !== null && notes.length > 0 && (
          <div className="feedback-buttons">
            <button type="button" className="primary" disabled={busy || left.length === 0} onClick={() => void all()}>
              {busy ? 'Sending…' : `Send all (${left.length})`}
            </button>
          </div>
        )}
        {(notes ?? []).map((n) => (
          <section key={n.id} aria-label={`Note ${n.id}`}>
            <h4>{n.jobTitle ?? n.jobId ?? 'A job'}</h4>
            <pre>{n.description}</pre>
            {said[n.id] ? (
              <p className={said[n.id]?.ok ? 'notice' : 'error'}>{said[n.id]?.text}</p>
            ) : (
              <div className="feedback-buttons">
                <button type="button" className="primary" disabled={busy} onClick={() => void one(n.id, 'feedbackApprove')}>
                  Send
                </button>
                <button type="button" disabled={busy} onClick={() => void one(n.id, 'feedbackDiscard')}>
                  Discard
                </button>
              </div>
            )}
          </section>
        ))}
        <div className="feedback-buttons">
          <button type="button" onClick={close}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

export function FeedbackForm({ screen, jobId, shot, close }: { screen: FeedbackScreen; jobId: string | null; shot: FeedbackShot | null; close: () => void }) {
  const api = useApi();
  const [text, setText] = useState('');
  const [type, setType] = useState<FeedbackType | null>(null);
  // Off by default: the window can show ticket or customer text, and an image can't be scanned for secrets.
  const [withShot, setWithShot] = useState(false);
  const [sending, setSending] = useState(false);
  const [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const ready = text.trim() !== '' && type !== null && !sending && said?.ok !== true;

  // Closing deletes the screenshot unless a kept item still names it (main checks), so none is left that won't be sent.
  const done = (): void => {
    if (shot) void api.dropFeedbackScreenshot?.(shot.id).catch(() => undefined);
    close();
  };

  const send = async (): Promise<void> => {
    if (!ready || type === null || !api.sendFeedback) return;
    setSending(true);
    try {
      setSaid(await api.sendFeedback({ type, text, screen, jobId, screenshotId: withShot && shot ? shot.id : null }));
    } catch (err) {
      setSaid({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="feedback-back" role="presentation" onClick={(e) => e.target === e.currentTarget && done()}>
      <form
        className="feedback-form"
        aria-label="Feedback"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <h3>Feedback</h3>
        <label className="feedback-field">
          What happened, and what did you expect?
          <textarea rows={5} value={text} onChange={(e) => setText(e.target.value)} autoFocus disabled={said?.ok === true} />
        </label>
        <div className="feedback-types" role="radiogroup" aria-label="Type">
          {FEEDBACK_TYPES.map((t) => (
            <label key={t}>
              <input type="radio" name="feedback-type" checked={type === t} onChange={() => setType(t)} disabled={said?.ok === true} /> {FEEDBACK_TYPE_LABEL[t]}
            </label>
          ))}
        </div>
        <label className="feedback-shot">
          <input type="checkbox" checked={withShot} disabled={!shot || said?.ok === true} onChange={(e) => setWithShot(e.target.checked)} /> Include a screenshot of
          this window{shot ? '' : " (it couldn't be taken)"}
        </label>
        {shot && withShot && <img className="feedback-preview" src={shot.preview} alt="The screenshot that will be sent" />}
        <p className="muted">
          ARIADNE adds its version, this screen ({screen}){jobId ? ` and the job (${jobId})` : ''}. Anything that looks like a password or key is removed
          before it is sent.
        </p>
        {said && <p className={said.ok ? 'notice' : 'error'}>{said.text}</p>}
        <div className="feedback-buttons">
          {said?.ok !== true && (
            <button type="submit" className="primary" disabled={!ready}>
              {sending ? 'Sending…' : 'Send'}
            </button>
          )}
          <button type="button" onClick={done}>
            {said ? 'Close' : 'Cancel'}
          </button>
        </div>
      </form>
    </div>
  );
}
