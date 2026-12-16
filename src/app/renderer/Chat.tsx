// The Chat screen, from the header: one running conversation (kept between sessions of the app), what the chat read
// for each answer, a box and Send, and New chat. Read-only in this slice: it answers from a masked copy of ARIADNE's
// state and changes nothing (docs/pilot.md, "Chat"). The API comes from useApi(), as every screen's does.

import { useEffect, useRef, useState } from 'react';
import type { ChatView } from '../../core/chat.js';
import { useApi } from './apiContext.js';

const WHO = { user: 'You', assistant: 'ARIADNE', note: 'Note' } as const;

export function Chat({ initial }: { initial?: ChatView }) {
  const api = useApi();
  const [view, setView] = useState<ChatView | null>(initial ?? null);
  const [text, setText] = useState('');
  const [said, setSaid] = useState<string | null>(null);
  const end = useRef<HTMLDivElement | null>(null);

  // The app says when the conversation changes (a message saved, a reply in, a New chat): read it again each time.
  useEffect(() => {
    let live = true;
    const load = (): void => {
      void api
        .chatState?.()
        .then((v) => live && setView(v))
        .catch(() => undefined);
    };
    load();
    const off = api.onChanged(load);
    return () => {
      live = false;
      off();
    };
  }, [api]);

  useEffect(() => {
    end.current?.scrollIntoView?.({ block: 'end' });
  }, [view?.messages.length, view?.busy]);

  if (!api.chatSend || !api.chatNew) {
    return (
      <main className="page chat">
        <h1>Chat</h1>
        <p className="muted">The chat isn't available in this window.</p>
      </main>
    );
  }
  const busy = view?.busy ?? false;
  const send = async (): Promise<void> => {
    const message = text.trim();
    if (message === '' || busy) return;
    setSaid(null);
    setText('');
    const why = await api.chatSend?.(message);
    // Refused before it was taken on: the message goes back in the box, with why.
    if (why) {
      setText(message);
      setSaid(why);
    }
  };
  const fresh = async (): Promise<void> => {
    setSaid((await api.chatNew?.()) ?? null);
  };

  return (
    <main className="page chat">
      <div className="chat-head">
        <h1>Chat</h1>
        <span className="muted small">Read-only: it answers from a copy of ARIADNE's jobs, projects, runs, repos and findings, and changes nothing.</span>
        <span className="grow" />
        <button type="button" onClick={() => void fresh()} disabled={busy} title="File this conversation away and start an empty one">
          New chat
        </button>
      </div>
      <div className="chat-transcript" aria-live="polite">
        {view === null ? (
          <p className="muted">Loading…</p>
        ) : view.messages.length === 0 ? (
          <p className="muted">Ask what is running and why, or to show a job's findings or plan.</p>
        ) : (
          view.messages.map((m, i) => (
            <div key={`${m.at}-${i}`} className={`chat-msg ${m.role}`}>
              <div className="chat-who">{WHO[m.role]}</div>
              {m.tools && m.tools.length > 0 && (
                <ul className="chat-tools">
                  {m.tools.map((t, j) => (
                    <li key={j}>{t}</li>
                  ))}
                </ul>
              )}
              <pre className="chat-text">{m.text}</pre>
            </div>
          ))
        )}
        {busy && <p className="muted chat-thinking">Thinking…</p>}
        {view?.error && <p className="chat-error">{view.error}</p>}
        <div ref={end} />
      </div>
      {said && <p className="chat-error">{said}</p>}
      <div className="chat-box">
        <textarea
          value={text}
          rows={3}
          placeholder="Ask about a job, a project, a repo or a finding (Ctrl+Enter sends)"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button type="button" className="primary" onClick={() => void send()} disabled={busy || text.trim() === ''}>
          Send
        </button>
      </div>
    </main>
  );
}
