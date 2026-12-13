// The header's Feedback form: what happened and what you expected, a type, and (if ticked) the screenshot the app took
// as the button was pressed. Send raises it in Jira at once, with no card; the form then says the key, or why it is
// kept for ARIADNE to send later. The version, the copy and the screen are added by the app, not typed.

import { useState } from 'react';
import type { FeedbackShot } from '../api.js';
import { FEEDBACK_TYPES, FEEDBACK_TYPE_LABEL, type FeedbackScreen, type FeedbackType } from '../../core/feedback.js';
import { useApi } from './apiContext.js';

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
