// Add a repo: clone one (under the work folder, or into a folder Nick chooses), or add one he has already cloned.
// Either way it asks whether the repo is business or personal, which sets its guardrails.
// The box's Add a repo tab shows it open (`inTab`), laid out as the box's other tabs, with no Close: the tabs are the
// way out. Elsewhere (an investigation's repo-found card, a project's Add a repo step) it is a link that opens a card
// with the clone URL filled in, and Close folds it back.

import { useState } from 'react';
import type { RepoKind } from '../../runner/repos.js';
import type { AddRepoResult } from '../api.js';
import { useApi } from './apiContext.js';
import { MirrorOffer, RepoMirrors } from './RepoMirrors.js';

/**
 * Git has no saved login for the repo's remote, so nothing was added: why, the steps worded for its host, and the two
 * buttons. Open a terminal here opens a tab in the repo's folder (`onOpen`, null in a host that can't); Check again adds
 * the repo with the same fields. No hooks, so a test can draw it and press its buttons.
 */
export function LoginSteps({
  login,
  busy,
  canCheck,
  onOpen,
  onCheck,
  said,
}: {
  login: { lead: string; steps: string[] };
  busy: boolean;
  canCheck: boolean;
  onOpen: (() => void) | null;
  onCheck: () => void;
  said: string | null;
}) {
  return (
    <div className="login-steps wide">
      <p className="error">{login.lead}</p>
      <ol>
        {login.steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      <div className="buttons">
        {onOpen && (
          <button type="button" disabled={busy} onClick={onOpen}>
            Open a terminal here
          </button>
        )}
        <button type="button" disabled={busy || !canCheck} onClick={onCheck}>
          Check again
        </button>
      </div>
      {said && <p className="muted small">{said}</p>}
    </div>
  );
}

export function AddRepo({
  initialUrl = '',
  startOpen = false,
  inTab = false,
  initialSaid = null,
}: {
  initialUrl?: string;
  startOpen?: boolean;
  inTab?: boolean;
  /** What the form starts out saying (a test's, to draw a result without a click). */
  initialSaid?: AddRepoResult | null;
}) {
  const api = useApi();
  const [opened, setOpen] = useState(startOpen);
  const open = inTab || opened;
  const [mode, setMode] = useState<'clone' | 'existing'>('clone');
  const [url, setUrl] = useState(initialUrl);
  const [folder, setFolder] = useState('');
  const [kind, setKind] = useState<RepoKind | ''>('');
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<AddRepoResult | null>(initialSaid);
  const [terminalSaid, setTerminalSaid] = useState<string | null>(null);

  if (!open) {
    return (
      <button type="button" className="link small" onClick={() => setOpen(true)}>
        Add a repo
      </button>
    );
  }
  const pick = async (): Promise<void> => {
    const picked = await api.pickFolder();
    if (picked) setFolder(picked);
  };
  const add = async (): Promise<void> => {
    if (kind === '') return;
    setBusy(true);
    setSaid(null);
    setTerminalSaid(null);
    const result = mode === 'clone' ? await api.addRepo(url, kind, folder || null) : await api.registerRepo(folder, kind);
    setBusy(false);
    setSaid(result);
    if (result.ok) {
      setUrl('');
      setFolder('');
      setKind('');
    }
  };
  const openTerminal = async (path: string): Promise<void> => {
    setTerminalSaid((await api.openRepoTerminal?.(path)) ?? null);
  };
  const ready = kind !== '' && (mode === 'clone' ? url.trim() !== '' : folder !== '');
  return (
    <div className={inTab ? 'start-row add-repo' : 'card'}>
      <label className="field">
        <span>The repo</span>
        <select value={mode} onChange={(e) => setMode(e.target.value as 'clone' | 'existing')}>
          <option value="clone">Clone it</option>
          <option value="existing">Already cloned</option>
        </select>
      </label>
      {mode === 'clone' && (
        <label className={inTab ? 'field grow' : 'field'}>
          <span>Clone URL</span>
          <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://… or git@…" />
        </label>
      )}
      <div className="field">
        <span>{mode === 'clone' ? 'Clone into' : 'Its folder'}</span>
        <div className="row">
          <span className="muted small">{folder || (mode === 'clone' ? 'the work folder' : 'none chosen')}</span>
          <button type="button" className="link small" disabled={busy} onClick={() => void pick()}>
            Choose…
          </button>
        </div>
      </div>
      <label className="field">
        <span>Business repo or personal?</span>
        <select value={kind} onChange={(e) => setKind(e.target.value as RepoKind | '')}>
          <option value="">Choose</option>
          <option value="business">Business</option>
          <option value="personal">Personal</option>
        </select>
      </label>
      <div className="buttons">
        <button type="button" className="primary" disabled={busy || !ready} onClick={() => void add()}>
          {busy ? 'Working…' : mode === 'clone' ? 'Clone' : 'Add it'}
        </button>
        {!inTab && (
          <button type="button" disabled={busy} onClick={() => setOpen(false)}>
            Close
          </button>
        )}
      </div>
      {said && !said.login && <p className={said.ok ? 'muted wide' : 'error wide'}>{said.text}</p>}
      {said?.ok && said.mirrorOffer && <MirrorOffer key={said.mirrorOffer.path} path={said.mirrorOffer.path} remotes={said.mirrorOffer.remotes} />}
      {said?.login && (
        <LoginSteps
          login={said.login}
          busy={busy}
          canCheck={ready}
          onOpen={api.openRepoTerminal ? () => void openTerminal(said.login?.path ?? '') : null}
          onCheck={() => void add()}
          said={terminalSaid}
        />
      )}
      {inTab && <RepoMirrors />}
    </div>
  );
}
