// Up next: one suggestion from the ND queue, with its reason, and Start / Skip / Not mine. It only suggests.

import { useState } from 'react';
import type { AppState } from '../api.js';

export function UpNextColumn({ state }: { state: AppState }) {
  const { suggestion, readAt, reading, error } = state.upNext;
  const [repo, setRepo] = useState('');
  const [why, setWhy] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const key = suggestion?.candidate.key ?? null;

  const act = async (run: () => Promise<string | null | void>): Promise<void> => {
    setBusy(true);
    setWhy(null);
    const said = await run();
    setBusy(false);
    if (typeof said === 'string') {
      setWhy(said);
      return;
    }
    // A repo picked for one ticket must not carry over to the next.
    setRepo('');
  };

  return (
    <div className="column up-next">
      <h2>
        Up next{' '}
        <button type="button" className="link small" disabled={reading} onClick={() => void act(() => window.workLoop.upNextRefresh())}>
          {reading ? 'reading…' : 'refresh'}
        </button>
      </h2>
      {suggestion && key ? (
        <div className="card">
          <span className="card-top">
            <strong>{key}</strong>
          </span>
          <span className="card-title">{suggestion.candidate.summary}</span>
          <span className="card-now">{suggestion.reason}</span>
          <label className="field">
            <span>Repo</span>
            <select value={repo} onChange={(e) => setRepo(e.target.value)}>
              <option value="">Pick the repo</option>
              {state.repos.map((r) => (
                <option key={r.path} value={r.path}>
                  {r.name}
                </option>
              ))}
            </select>
          </label>
          <div className="buttons">
            <button type="button" className="primary" disabled={busy || !repo} onClick={() => void act(() => window.workLoop.upNextStart(key, repo))}>
              Start
            </button>
            <button type="button" disabled={busy} onClick={() => void act(() => window.workLoop.upNextSkip(key))}>
              Skip
            </button>
            <button type="button" disabled={busy} onClick={() => void act(() => window.workLoop.upNextNotMine(key))}>
              Not mine
            </button>
          </div>
        </div>
      ) : (
        <p className="muted">{reading ? 'Reading Jira…' : readAt ? 'Nothing to suggest.' : 'Not read yet.'}</p>
      )}
      {why && <p className="error">{why}</p>}
      {error && <p className="error">{error}</p>}
      {readAt && <p className="muted small">Read {new Date(readAt).toLocaleTimeString()}</p>}
    </div>
  );
}
