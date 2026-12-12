// The window: My agents, or one job. All state comes from the main process; this only draws it.

import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { AppState, WorkLoopApi } from '../api.js';
import { boardOf } from '../board.js';
import { Board } from './Board.js';
import { Dashboard } from './Dashboard.js';
import { JobScreen } from './JobScreen.js';

/** My agents (the board), or What's happening. A job's screen opens over either, and Back returns to it. */
type View = 'agents' | 'happening';

declare global {
  interface Window {
    workLoop: WorkLoopApi;
  }
}

function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [version, setVersion] = useState(0);
  const [jobId, setJobId] = useState<string | null>(null);
  const [view, setView] = useState<View>('agents');
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const load = (): void => {
      void window.workLoop.state().then((s) => {
        setState(s);
        setVersion((v) => v + 1);
        setNow(Date.now());
      });
    };
    load();
    const offChanged = window.workLoop.onChanged(load);
    const offShow = window.workLoop.onShowJob((id) => setJobId(id));
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      offChanged();
      offShow();
      clearInterval(tick);
    };
  }, []);

  if (!state) return <p className="page">Loading…</p>;
  const board = boardOf(state.jobs, now);
  const job = jobId ? state.jobs.find((j) => j.id === jobId) : undefined;
  const show = (v: View): void => {
    setJobId(null);
    setView(v);
  };

  return (
    <>
      <header className="top">
        <button type="button" className="brand" aria-current={!job && view === 'agents' ? 'page' : undefined} onClick={() => show('agents')}>
          Work Loop
        </button>
        <button type="button" className="nav" aria-current={!job && view === 'happening' ? 'page' : undefined} onClick={() => show('happening')}>
          What's happening
        </button>
        <span className="grow" />
        <span>
          {board.running} running · <span className={board.waitingOnYou > 0 ? 'hot' : ''}>{board.waitingOnYou} waiting on you</span>
        </span>
      </header>
      {job ? (
        <JobScreen job={job} repos={state.repos} version={version} back={() => setJobId(null)} />
      ) : view === 'happening' ? (
        <Dashboard jobs={state.jobs} version={version} now={now} open={setJobId} />
      ) : (
        <Board state={state} now={now} open={setJobId} />
      )}
    </>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
