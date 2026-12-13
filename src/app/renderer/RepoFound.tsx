// An investigation's result: Start the ticket in the repo it found, or Add a repo first if the app doesn't know it.

import { useState } from 'react';
import type { Job } from '../../core/job.js';
import { isCloneUrl, matchRepo } from '../board.js';
import type { KnownRepo } from '../request.js';
import { AddRepo } from './AddRepo.js';
import { CancelButton } from './CancelButton.js';
import { useApi } from './apiContext.js';

export function RepoFound({ job, repo, why, repos }: { job: Job; repo: string; why: string; repos: KnownRepo[] }) {
  const api = useApi();
  const known = matchRepo(repo, repos);
  const [picked, setPicked] = useState(known?.path ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const start = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    const said = await api.investigateStart(job.id, picked);
    setBusy(false);
    if (said) setError(said);
  };
  return (
    <>
      <p>
        It's in <strong>{repo}</strong>
        {why ? `: ${why}` : '.'}
      </p>
      {!known && <p className="muted">The app doesn't know that repo yet: add it below, or pick the one it is.</p>}
      <label className="field">
        <span>Start in</span>
        <select value={picked || known?.path || ''} onChange={(e) => setPicked(e.target.value)}>
          <option value="">Pick the repo</option>
          {repos.map((r) => (
            <option key={r.path} value={r.path}>
              {r.name}
            </option>
          ))}
        </select>
      </label>
      <div className="actions">
        <button type="button" className="primary" disabled={busy || !(picked || known)} onClick={() => void start()}>
          Start there
        </button>
        <CancelButton job={job} done={(said, cancelled) => setError(cancelled ? null : said)} />
      </div>
      {!known && <AddRepo initialUrl={isCloneUrl(repo) ? repo : ''} startOpen />}
      {error && <p className="error">{error}</p>}
    </>
  );
}
