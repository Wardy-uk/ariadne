// The "Start in the repo found?" card: an investigation's result, or a ticket job's wrong-repo stop (understand found the
// change belongs elsewhere). Start there makes the ticket's job in that repo, and Add a repo comes first if the app doesn't
// know it. A stop that names several repos lists each with its own Start there: each job is one part of the ticket. When the
// job's own start remembered "<product> is in this repo", one tick (on by default) takes that guess back. Nothing starts
// but a press.

import { useState } from 'react';
import type { Job, RepoFoundWait } from '../../core/job.js';
import { isCloneUrl, matchRepo } from '../board.js';
import type { KnownRepo } from '../request.js';
import { AddRepo } from './AddRepo.js';
import { CancelButton } from './CancelButton.js';
import { useApi } from './apiContext.js';

export function RepoFound({ job, wait, repos }: { job: Job; wait: RepoFoundWait; repos: KnownRepo[] }) {
  const api = useApi();
  const entries = wait.repos && wait.repos.length > 0 ? wait.repos : [{ repo: wait.repo, why: wait.why }];
  const several = entries.length > 1;
  const forgetting = wait.forget ?? null;
  const [forget, setForget] = useState(true);
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      {several && <p>The change belongs in {entries.length} repos. Start there in each: every job is one part of the ticket.</p>}
      {entries.map((entry, i) => (
        <RepoRow
          key={entry.repo}
          job={job}
          entry={entry}
          part={several ? { n: i + 1, of: entries.length } : null}
          startedAs={wait.started?.find((s) => s.repo === entry.repo)?.jobId ?? null}
          repos={repos}
          forget={forgetting !== null && forget}
          onError={setError}
        />
      ))}
      {forgetting && (
        <label className="check">
          <input type="checkbox" checked={forget} onChange={(e) => setForget(e.target.checked)} />
          <span>
            Forget that {forgetting.product} is in {repoName(forgetting.repoPath, repos)}
          </span>
        </label>
      )}
      <div className="actions">
        <CancelButton
          job={job}
          before={forgetting && forget ? () => api.forgetGuess?.(job.id) ?? Promise.resolve(null) : undefined}
          done={(said, cancelled) => setError(cancelled ? null : said)}
        />
      </div>
      {error && <p className="error">{error}</p>}
    </>
  );
}

function RepoRow({
  job,
  entry,
  part,
  startedAs,
  repos,
  forget,
  onError,
}: {
  job: Job;
  entry: { repo: string; why: string };
  part: { n: number; of: number } | null;
  startedAs: string | null;
  repos: KnownRepo[];
  forget: boolean;
  onError: (text: string | null) => void;
}) {
  const api = useApi();
  const repo = entry.repo;
  const known = matchRepo(repo, repos);
  const [picked, setPicked] = useState(known?.path ?? '');
  const [busy, setBusy] = useState(false);
  const start = async (): Promise<void> => {
    setBusy(true);
    onError(null);
    const said = await api.investigateStart(job.id, picked || known?.path || '', part ? entry.repo : null, forget);
    setBusy(false);
    if (said) onError(said);
  };
  return (
    <div className="repo-found-row">
      <p>
        {part ? `Part ${part.n} of ${part.of}: ` : ''}It's in <strong>{entry.repo}</strong>
        {entry.why ? `: ${entry.why}` : '.'}
      </p>
      {!known && !startedAs && <p className="muted">The app doesn't know that repo yet: add it below, or pick the one it is.</p>}
      <label className="field">
        <span>Start in</span>
        <select value={picked || known?.path || ''} disabled={startedAs !== null} onChange={(e) => setPicked(e.target.value)}>
          <option value="">Pick the repo</option>
          {repos.map((r) => (
            <option key={r.path} value={r.path}>
              {r.name}
            </option>
          ))}
        </select>
      </label>
      <div className="actions">
        <button type="button" className="primary" disabled={busy || startedAs !== null || !(picked || known)} onClick={() => void start()}>
          {startedAs !== null ? `Started as ${startedAs}` : 'Start there'}
        </button>
      </div>
      {!known && !startedAs && <AddRepo initialUrl={isCloneUrl(repo) ? repo : ''} startOpen />}
    </div>
  );
}

function repoName(path: string, repos: KnownRepo[]): string {
  const key = path.replace(/\\/g, '/').toLowerCase();
  return repos.find((r) => r.path.replace(/\\/g, '/').toLowerCase() === key)?.name ?? (path.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? path);
}
