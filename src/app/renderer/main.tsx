// The window: My agents, one job, or About. All state comes from the main process; this only draws it.

import { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { APP_NAME } from '../about.js';
import type { AppState, WorkLoopApi } from '../api.js';
import { boardOf } from '../board.js';
import { About } from './About.js';
import { Board } from './Board.js';
import { JobScreen } from './JobScreen.js';

/** What the window shows: the board, one job, or About. */
type View = { kind: 'board' } | { kind: 'job'; jobId: string } | { kind: 'about' };
const BOARD: View = { kind: 'board' };
const ABOUT_VIEW: View = { kind: 'about' };

declare global {
  interface Window {
    workLoop: WorkLoopApi;
  }
}

function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [version, setVersion] = useState(0);
  const [view, setView] = useState<View>(BOARD);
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
    const offShow = window.workLoop.onShowJob((jobId) => setView({ kind: 'job', jobId }));
    const offAbout = window.workLoop.onShowAbout(() => setView(ABOUT_VIEW));
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      offChanged();
      offShow();
      offAbout();
      clearInterval(tick);
    };
  }, [load]);

  if (!state) return <p className="page">Loading…</p>;
  const board = boardOf(state.jobs, now);
  const job = view.kind === 'job' ? state.jobs.find((j) => j.id === view.jobId) : undefined;
  const toBoard = (): void => setView(BOARD);

  return (
    <>
      <header className="top">
        <button type="button" className="brand" onClick={toBoard}>
          {APP_NAME}
        </button>
        <span className="grow" />
        <span>
          {board.running} running · <span className={board.waitingOnYou > 0 ? 'hot' : ''}>{board.waitingOnYou} waiting on you</span>
        </span>
        <button type="button" onClick={() => setView(ABOUT_VIEW)}>
          About
        </button>
      </header>
      {view.kind === 'about' ? (
        <About back={toBoard} />
      ) : job ? (
        <JobScreen job={job} repos={state.repos} version={version} back={toBoard} />
      ) : (
        <Board state={state} now={now} open={(jobId) => setView({ kind: 'job', jobId })} reload={load} />
      )}
    </>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
