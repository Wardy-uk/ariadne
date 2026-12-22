// Up next: one suggestion from the ND queue, with its reason, and Start / Skip / Not mine / Add to project. It only suggests.
// Once none of Nick's own is left, it asks before suggesting tickets not assigned to him.
// (Add a repo is the box's tab, not this column's.)

import { useState } from 'react';
import type { AppState } from '../api.js';
import { addToProjectStep, openProjectsOf } from '../../core/project.js';
import { signInLine } from '../../core/signin.js';
import { INVESTIGATE } from '../board.js';
import { NO_REPOS_YET } from '../box.js';
import { QueuedStarts } from './QueuedStarts.js';
import { SignInButton } from './Setup.js';
import { useApi } from './apiContext.js';

export function UpNextColumn({
  state,
  openSetup,
  openProject,
}: {
  state: AppState;
  openSetup?: () => void;
  /** Add to project: opens that project's Add a job on From Jira with these keys found and ticked. None in other hosts, so no button. */
  openProject?: (name: string, keys: string[]) => void;
}) {
  const api = useApi();
  const { suggestion, askOthers, readAt, reading, error, product } = state.upNext;
  const signIn = state.upNext.signIn ?? null;
  // twg's account isn't confirmed: Up next reads nothing as it until it is, and says so instead of a suggestion.
  const accountHold = state.upNext.accountHold ?? null;
  const [picked, setPicked] = useState('');
  const [remember, setRemember] = useState(true);
  const [why, setWhy] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Add to project with several open projects: the choice, shown under the buttons.
  const [choosing, setChoosing] = useState(false);
  const key = suggestion?.candidate.key ?? null;
  const open = openProjectsOf(state.projects?.projects ?? []);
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
        <button type="button" className="link small" disabled={reading} onClick={() => void act(() => api.upNextRefresh())}>
          {reading ? 'reading…' : 'refresh'}
        </button>
      </h2>
      {accountHold ? (
        <div className="card">
          <span className="card-title">
            <strong>{accountHold}</strong>
          </span>
          <span className="card-now">Up next reads Jira through twg, as you. It reads once you confirm on Setup that twg is signed in as you.</span>
          {openSetup && (
            <div className="buttons">
              <button type="button" className="primary" onClick={openSetup}>
                Open Setup
              </button>
            </div>
          )}
        </div>
      ) : suggestion && key ? (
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
          {state.repos.length === 0 && <span className="card-now">{NO_REPOS_YET}</span>}
          {rememberable && (
            <label className="check">
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> Remember: {product} is in this repo
            </label>
          )}
          <div className="buttons">
            <button type="button" className="primary" disabled={busy || !repo} onClick={() => void act(() => api.upNextStart(key, repo, rememberable && remember))}>
              {repo === INVESTIGATE ? 'Investigate' : 'Start'}
            </button>
            <button type="button" disabled={busy} onClick={() => void act(() => api.upNextSkip(key))}>
              Skip
            </button>
            <button type="button" disabled={busy} onClick={() => void act(() => api.upNextNotMine(key))}>
              Not mine
            </button>
            {openProject && (
              <button
                type="button"
                disabled={busy || open.length === 0}
                title={open.length === 0 ? 'No open project' : 'Put this ticket in a project as a planned job. Nothing starts.'}
                onClick={() => {
                  // One open project: straight there. Several: ask which first. Adding is Add a job's; nothing starts here.
                  const next = addToProjectStep(open);
                  if (next.step === 'open') openProject(next.project, [key]);
                  else if (next.step === 'choose') setChoosing(!choosing);
                }}
              >
                Add to project
              </button>
            )}
          </div>
          {openProject && choosing && open.length > 1 && (
            <ProjectChoice
              names={open.map((p) => p.name)}
              open={(name) => {
                setChoosing(false);
                openProject(name, [key]);
              }}
              cancel={() => setChoosing(false)}
            />
          )}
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
            <button type="button" className="primary" disabled={busy} onClick={() => void act(() => api.upNextAllowOthers())}>
              Yes, suggest them
            </button>
          </div>
        </div>
      ) : signIn ? (
        // twg said it is signed out: the sign-in, not twg's raw error. Up next reads again once twg is signed in.
        <div className="card">
          <span className="card-title">
            <strong>{signInLine(signIn)}</strong>
          </span>
          <span className="card-now">Up next reads Jira through twg, as you. It reads again once twg {signIn.missing ? 'is installed and signed in' : 'is signed in'}.</span>
          <div className="buttons">
            <SignInButton hold={signIn} />
          </div>
        </div>
      ) : (
        <p className="muted">{reading ? 'Reading Jira…' : readAt ? 'Nothing to suggest.' : 'Not read yet.'}</p>
      )}
      <QueuedStarts queue={state.startQueue} />
      {why && <p className="error">{why}</p>}
      {error && !signIn && !accountHold && <p className="error">{error}</p>}
      {readAt && <p className="muted small">Read {new Date(readAt).toLocaleTimeString()}</p>}
    </div>
  );
}


/** Add to project with several open projects: which one to open, before anything opens. */
export function ProjectChoice({ names, open, cancel }: { names: string[]; open: (name: string) => void; cancel: () => void }) {
  const [project, setProject] = useState(names[0] ?? '');
  return (
    <div className="buttons add-to-project">
      <select aria-label="Project" value={project} onChange={(e) => setProject(e.target.value)}>
        {names.map((n) => (
          <option key={n} value={n}>
            {n}
          </option>
        ))}
      </select>
      <button type="button" className="primary" disabled={!project} onClick={() => open(project)}>
        Open
      </button>
      <button type="button" onClick={cancel}>
        Cancel
      </button>
    </div>
  );
}
