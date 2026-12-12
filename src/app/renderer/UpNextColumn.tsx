// Up next: one suggestion from the ND queue, with its reason, and Start / Skip / Not mine. It only suggests.
// Below it, Add a repo clones one under the work root.

import { useState } from 'react';
import type { AppState } from '../api.js';
import type { RepoKind } from '../../runner/repos.js';

export function UpNextColumn({ state }: { state: AppState }) {
  const { suggestion, readAt, reading, error, product } = state.upNext;
  const [picked, setPicked] = useState('');
  const [remember, setRemember] = useState(true);
  const [why, setWhy] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const key = suggestion?.candidate.key ?? null;
  // The repo the ticket's product names is offered first; Nick can pick another.
  const repo = picked || state.upNext.repoPath || '';
  const rememberable = product !== null && repo !== '' && repo !== state.upNext.repoPath;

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
      <AddRepo />
    </div>
  );
}

function AddRepo() {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState('');
  const [kind, setKind] = useState<RepoKind | ''>('');
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);

  if (!open) {
    return (
      <button type="button" className="link small" onClick={() => setOpen(true)}>
        Add a repo
      </button>
    );
  }
  const add = async (): Promise<void> => {
    if (kind === '') return;
    setBusy(true);
    setSaid(null);
    const result = await window.workLoop.addRepo(url, kind);
    setBusy(false);
    setSaid(result);
    if (result.ok) {
      setUrl('');
      setKind('');
    }
  };
  return (
    <div className="card">
      <label className="field">
        <span>Clone URL</span>
        <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://… or git@…" />
      </label>
      <label className="field">
        <span>Business repo or personal?</span>
        <select value={kind} onChange={(e) => setKind(e.target.value as RepoKind | '')}>
          <option value="">Choose</option>
          <option value="business">Business</option>
          <option value="personal">Personal</option>
        </select>
      </label>
      <div className="buttons">
        <button type="button" className="primary" disabled={busy || !url.trim() || kind === ''} onClick={() => void add()}>
          {busy ? 'Cloning…' : 'Clone'}
        </button>
        <button type="button" disabled={busy} onClick={() => setOpen(false)}>
          Close
        </button>
      </div>
      {said && <p className={said.ok ? 'muted' : 'error'}>{said.text}</p>}
    </div>
  );
}
