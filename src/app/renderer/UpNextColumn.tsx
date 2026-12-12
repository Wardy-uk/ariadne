// Up next: one suggestion from the ND queue, with its reason, and Start / Skip / Not mine. It only suggests.
// Once none of Nick's own is left, it asks before suggesting tickets not assigned to him.
// Below it, Add a repo clones one, or adds one already cloned.

import { useState } from 'react';
import type { AppState } from '../api.js';
import { INVESTIGATE } from '../board.js';
import { AddRepo } from './AddRepo.js';

export function UpNextColumn({ state }: { state: AppState }) {
  const { suggestion, askOthers, readAt, reading, error, product } = state.upNext;
  const [picked, setPicked] = useState('');
  const [remember, setRemember] = useState(true);
  const [why, setWhy] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const key = suggestion?.candidate.key ?? null;
  // The repo the ticket's product names is offered first; Nick can pick another.
  const repo = picked || state.upNext.repoPath || '';
  const rememberable = product !== null && repo !== '' && repo !== INVESTIGATE && repo !== state.upNext.repoPath;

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
    setPicked('');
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
          {product && <span className="card-now">Product: {product}</span>}
          <label className="field">
            <span>Repo</span>
            <select value={repo} onChange={(e) => setPicked(e.target.value)}>
              <option value="">Pick the repo</option>
              <option value={INVESTIGATE}>Not sure: investigate first</option>
              {state.repos.map((r) => (
                <option key={r.path} value={r.path}>
                  {r.name}
                </option>
              ))}
            </select>
          </label>
          {rememberable && (
            <label className="check">
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> Remember: {product} is in this repo
            </label>
          )}
          <div className="buttons">
            <button type="button" className="primary" disabled={busy || !repo} onClick={() => void act(() => window.workLoop.upNextStart(key, repo, rememberable && remember))}>
              {repo === INVESTIGATE ? 'Investigate' : 'Start'}
            </button>
            <button type="button" disabled={busy} onClick={() => void act(() => window.workLoop.upNextSkip(key))}>
              Skip
            </button>
            <button type="button" disabled={busy} onClick={() => void act(() => window.workLoop.upNextNotMine(key))}>
              Not mine
            </button>
          </div>
        </div>
      ) : askOthers > 0 ? (
        <div className="card">
          <span className="card-title">
            <strong>None of yours left.</strong>
          </span>
          <span className="card-now">
            {askOthers} other{askOthers === 1 ? '' : 's'} in BAU / Chapter C {askOthers === 1 ? 'is' : 'are'} waiting (unassigned or someone
            else&apos;s). Suggest them?
          </span>
          <div className="buttons">
            <button type="button" className="primary" disabled={busy} onClick={() => void act(() => window.workLoop.upNextAllowOthers())}>
              Yes, suggest them
            </button>
          </div>
        </div>
      ) : (
        <p className="muted">{reading ? 'Reading Jira…' : readAt ? 'Nothing to suggest.' : 'Not read yet.'}</p>
      )}
      {why && <p className="error">{why}</p>}
      {error && <p className="error">{error}</p>}
      {readAt && <p className="muted small">Read {new Date(readAt).toLocaleTimeString()}</p>}
      <AddRepo />
    </div>
  );
}

