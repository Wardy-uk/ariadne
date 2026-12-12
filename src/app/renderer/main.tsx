// The window: My agents, or one job. All state comes from the main process; this only draws it.

import { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { AppState, WorkLoopApi } from '../api.js';
import { boardOf } from '../board.js';
import { Board } from './Board.js';
import { JobScreen } from './JobScreen.js';

declare global {
  interface Window {
    workLoop: WorkLoopApi;
  }
}

function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [version, setVersion] = useState(0);
  const [jobId, setJobId] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());

  // Rereads the whole state, repos.json included: on the app's changed signal, and from the box's refresh link.
  const load = useCallback((): void => {
    void window.workLoop.state().then((s) => {
      setState(s);
      setVersion((v) => v + 1);
      setNow(Date.now());
    });
  }, []);

  useEffect(() => {
    load();
    const offChanged = window.workLoop.onChanged(load);
    const offShow = window.workLoop.onShowJob((id) => setJobId(id));
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      offChanged();
      offShow();
      clearInterval(tick);
    };
  }, [load]);

  if (!state) return <p className="page">Loading…</p>;
  const board = boardOf(state.jobs, now);
  const job = jobId ? state.jobs.find((j) => j.id === jobId) : undefined;

  return (
    <>
      <header className="top">
        <button type="button" className="brand" onClick={() => setJobId(null)}>
          Work Loop
        </button>
        <span className="grow" />
        <span>
          {board.running} running · <span className={board.waitingOnYou > 0 ? 'hot' : ''}>{board.waitingOnYou} waiting on you</span>
        </span>
      </header>
      {job ? <JobScreen job={job} repos={state.repos} version={version} back={() => setJobId(null)} /> : <Board state={state} now={now} open={setJobId} reload={load} />}
    </>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
