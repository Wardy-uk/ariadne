// A single-ticket triage's code fix that isn't certain of its repo: one card, a repo list (the repos it named first, then every
// other known repo), Start there (the ticket job starts in it, with its usual gates) or Not now (nothing starts).

import { useState } from 'react';
import type { Job } from '../../core/job.js';
import type { KnownRepo } from '../request.js';
import { AddRepo } from './AddRepo.js';
import { useApi } from './apiContext.js';

export function TriageRepo({ job, candidates, why, repos }: { job: Job; candidates: string[]; why: string; repos: KnownRepo[] }) {
  const api = useApi();
  const named = candidates.map((n) => repos.find((r) => r.name === n)).filter((r): r is KnownRepo => r !== undefined);
  const ordered = [...named, ...repos.filter((r) => !named.includes(r))];
  const [picked, setPicked] = useState(named.length === 1 ? (named[0]?.path ?? '') : '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (call: () => Promise<string | null>): Promise<void> => {
    setBusy(true);
    setError(null);
    const said = await call();
    setBusy(false);
    if (said) setError(said);
  };
  const start = (): Promise<void> => run(async () => (api.triageStart ? api.triageStart(job.id, picked) : 'This window can\'t start the job.'));
  const later = (): Promise<void> => run(() => api.answer(job.id, { type: 'TriageRepoLater' }));
  return (
    <>
      <p className="ask">
        <strong>Which repo for the code fix?</strong>
      </p>
      <p>{why}.</p>
      <label className="field">
        <span>Start in</span>
        <select value={picked} onChange={(e) => setPicked(e.target.value)}>
          <option value="">Pick the repo</option>
          {ordered.map((r) => (
            <option key={r.path} value={r.path}>
              {r.name}
            </option>
          ))}
        </select>
      </label>
      <p className="muted small">
        <strong>Start there:</strong> adds the ticket job in that repo, with its usual size limits, plan gate, review and PR gates. <strong>Not now:</strong> drops this card and starts nothing.
      </p>
      <div className="actions">
        <button type="button" className="primary" disabled={busy || !picked} onClick={() => void start()}>
          Start there
        </button>
        <button type="button" disabled={busy} onClick={() => void later()}>
          Not now
        </button>
      </div>
      <AddRepo />
      {error && <p className="error">{error}</p>}
    </>
  );
}
