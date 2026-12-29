// The window: My agents, What's happening, one job, or About. All state comes from the main process; this only draws it.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { APP_NAME } from '../about.js';
import type { AppState, FeedbackShot, WorkLoopApi } from '../api.js';
import type { FeedbackScreen } from '../../core/feedback.js';
import { FeedbackForm } from './Feedback.js';
import { boardOf } from '../board.js';
import { singleFlight } from '../refresh.js';
import { versionLabel } from '../../core/appupdate.js';
import { About } from './About.js';
import { Banner } from './Banner.js';
import { Board } from './Board.js';
import { Chat } from './Chat.js';
import { CostScreen } from './CostScreen.js';
import { usageOf } from '../banner.js';
import { Dashboard } from './Dashboard.js';
import { GoalScreen } from './GoalScreen.js';
import { Goals } from './Goals.js';
import { JobScreen } from './JobScreen.js';
import { Plans } from './Plans.js';
import { TriageRun } from './TriageRun.js';
import { ProjectScreen } from './ProjectScreen.js';
import { RefreshButton } from './RefreshButton.js';
import { Options } from './Options.js';
import { Setup } from './Setup.js';
import { todayLine } from '../options.js';
import { ApiProvider } from './apiContext.js';
import { setupNeedsYou, waitingCount } from '../setup.js';
import { AccountHoldContext } from './accountHold.js';

/**
 * My agents (the board), What's happening, Plans (every project's plan), Setup (each tool's install and sign-in), or
 * About. A job's screen opens over the first three, and Back returns to it.
 */
type View = 'agents' | 'happening' | 'plans' | 'goals' | 'triage' | 'chat' | 'cost' | 'setup' | 'options' | 'about';

declare global {
  interface Window {
    workLoop: WorkLoopApi;
  }
}

function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [version, setVersion] = useState(0);
  const [jobId, setJobIdOnly] = useState<string | null>(null);
  // A project's screen, from Open project: over the board, like a job's. A job opened from it goes back to the board.
  const [projectName, setProjectName] = useState<string | null>(null);
  // Opened from "3 new feedback items": the work items its Add a job lists on From Jira.
  const [projectKeys, setProjectKeys] = useState<string[] | null>(null);
  // Opened from Up next's Add to project: those keys come ticked, not only listed.
  const [projectTick, setProjectTick] = useState(false);
  const [view, setView] = useState<View>('agents');
  // A goal's screen, from the Goals list: a job opened from it goes Back to it.
  const [goalId, setGoalId] = useState<string | null>(null);
  const setJobId = useCallback((id: string | null): void => {
    setProjectName(null);
    setJobIdOnly(id);
  }, []);
  const [now, setNow] = useState(Date.now());

  const [refreshing, setRefreshing] = useState(false);
  // The Feedback form, open over the screen, with the screenshot taken as it opened (null if none could be).
  const [feedback, setFeedback] = useState<{ shot: FeedbackShot | null } | null>(null);

  // Rereads the whole state, repos.json and projects included: on the app's changed signal, on focus, from the box's
  // refresh link and from the header's Refresh. Returns the read, so Refresh can wait for it; a rejection keeps the
  // last state.
  const load = useCallback(
    (): Promise<void> =>
      window.workLoop.state().then((s) => {
        setState(s);
        setVersion((v) => v + 1);
        setNow(Date.now());
      }),
    [],
  );
  // The header's Refresh: the same reread, one at a time. It never reads Jira and never changes the view.
  const refresh = useMemo(() => singleFlight(load, setRefreshing), [load]);

  useEffect(() => {
    load();
    const offChanged = window.workLoop.onChanged(load);
    const offShow = window.workLoop.onShowJob(setJobId);
    const offAbout = window.workLoop.onShowAbout(() => {
      setJobId(null);
      setView('about');
    });
    // The startup check found a tool not ticked (always on a first run), or a Setup notification was clicked.
    const offSetup = window.workLoop.onShowSetup(() => {
      setJobId(null);
      setView('setup');
    });
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      offChanged();
      offShow();
      offAbout();
      offSetup();
      clearInterval(tick);
    };
  }, [load, setJobId]);

  // What the window is showing, for the attended clock: told to the main process when the view or job changes and on
  // each redraw (`state` is new on every changed signal). Only the last value is kept there, in memory.
  useEffect(() => {
    const onJob = jobId !== null && (state?.jobs.some((j) => j.id === jobId) ?? false);
    const shown = onJob ? 'job' : projectName ? 'project' : view === 'agents' ? 'board' : view;
    void window.workLoop.showing?.(shown, onJob ? jobId : null)?.catch(() => undefined);
  }, [state, jobId, projectName, view]);

  if (!state) return <p className="page">Loading…</p>;
  const board = boardOf(state.jobs, now);
  // Every job that waits on you, and each tool now signed in to another account than the one confirmed.
  const waiting = waitingCount(board.waitingOnYou, state.setup);
  const job = jobId ? state.jobs.find((j) => j.id === jobId) : undefined;
  // A project that has gone (its file removed or broken) falls back to the board.
  const project = projectName ? state.projects.projects.find((p) => p.name.toLowerCase() === projectName.toLowerCase()) : undefined;
  const openProject = (name: string, newKeys?: string[], tick = false): void => {
    setJobIdOnly(null);
    setView('agents');
    setProjectName(name);
    setProjectKeys(newKeys ?? null);
    setProjectTick(tick);
  };
  const show = (v: View): void => {
    setJobId(null);
    setGoalId(null);
    setView(v);
  };
  const goal = goalId && state.goals ? state.goals.details[goalId] : undefined;
  // The screen the Feedback form says it came from: a job's or a project's over the view, else the view.
  const screen: FeedbackScreen = job ? 'job' : project ? 'project' : view;
  // The screenshot is taken first, so it shows the window as it was, not the form.
  const openFeedback = async (): Promise<void> => {
    const shot = await (window.workLoop.feedbackScreenshot?.() ?? Promise.resolve(null)).catch(() => null);
    setFeedback({ shot });
  };

  return (
    <AccountHoldContext.Provider value={state.jiraHold ?? null}>
      <header className="top">
        <button type="button" className="brand" aria-current={!job && view === 'agents' ? 'page' : undefined} onClick={() => show('agents')}>
          {APP_NAME}
        </button>
        <button type="button" className="nav" aria-current={!job && view === 'happening' ? 'page' : undefined} onClick={() => show('happening')}>
          What's happening
        </button>
        <button type="button" className="nav" aria-current={!job && !project && view === 'plans' ? 'page' : undefined} onClick={() => show('plans')}>
          Plans
        </button>
        <button type="button" className="nav" aria-current={!job && !project && view === 'chat' ? 'page' : undefined} title="Ask about jobs, projects, repos and findings (read-only)" onClick={() => show('chat')}>
          Chat
        </button>
        {window.workLoop.costView && (
          <button type="button" className="nav" aria-current={!job && !project && view === 'cost' ? 'page' : undefined} title="What the runs consumed, as API-equivalent cost (an estimate on a seat, not a bill)" onClick={() => show('cost')}>
            Cost
          </button>
        )}
        {state.goals && (
          <button type="button" className="nav" aria-current={!job && !project && view === 'goals' ? 'page' : undefined} title="Outcomes that point at planned jobs, ranked" onClick={() => show('goals')}>
            Goals
          </button>
        )}
        {state.triageRuns && (
          <button type="button" className="nav" aria-current={!job && !project && view === 'triage' ? 'page' : undefined} title="Triage a list of tickets oldest first, then review each verdict" onClick={() => show('triage')}>
            Triage
          </button>
        )}
        <span className="grow" />
        <span>
          {board.running} running · <span className={waiting > 0 ? 'hot' : ''}>{waiting} waiting on you</span>
          {state.todayCostUsd !== undefined && (
            <span className="muted" title="The cost claude reported for the steps ended since midnight: its API-equivalent figure, not a bill">
              {' · '}
              {todayLine(state.todayCostUsd)}
            </span>
          )}
        </span>
        <RefreshButton busy={refreshing} onClick={() => void refresh()} />
        <button
          type="button"
          className="nav"
          aria-current={!job && !project && view === 'setup' ? 'page' : undefined}
          title={setupNeedsYou(state.setup) ? 'A tool needs installing or signing in' : 'Every tool is installed and signed in'}
          onClick={() => show('setup')}
        >
          Setup{setupNeedsYou(state.setup) && <span className="setup-dot" aria-label="needs you" />}
        </button>
        {state.models && (
          <button
            type="button"
            className="nav"
            aria-current={!job && !project && view === 'options' ? 'page' : undefined}
            title="The model and effort each step runs on"
            onClick={() => show('options')}
          >
            Options
          </button>
        )}
        <button type="button" onClick={() => void openFeedback()} title="Tell the ARIADNE team about a bug, something confusing, or an idea">
          Feedback
        </button>
        <button type="button" onClick={() => show('about')}>
          About
        </button>
        {versionLabel(state.update?.current) && (
          <span className="version-tag" title="The ARIADNE version you are running">
            {versionLabel(state.update?.current)}
          </span>
        )}
      </header>
      {feedback && <FeedbackForm screen={screen} jobId={job?.id ?? null} shot={feedback.shot} close={() => setFeedback(null)} />}
      <Banner jobs={state.jobs} data={state.banner} now={now} open={setJobId} openHappening={() => show('happening')} update={state.update} />
      {job ? (
        <JobScreen
          job={job}
          repos={state.repos}
          version={version}
          back={() => setJobId(null)}
          others={{ jobs: state.jobs, runs: state.banner.runs, now, open: setJobId }}
          {...(state.goals?.serves[job.id] ? { serves: state.goals.serves[job.id] } : {})}
        />
      ) : project ? (
        <ProjectScreen
          key={`${project.name}\n${(projectKeys ?? []).join(' ')}\n${projectTick}`}
          project={project}
          jobs={state.jobs}
          open={setJobId}
          back={() => setProjectName(null)}
          projects={state.projects.projects}
          repos={state.repos}
          newKeys={projectKeys}
          tickKeys={projectTick}
          hold={state.jiraHold ?? null}
          {...(state.modelTags ? { tags: state.modelTags } : {})}
        />
      ) : view === 'about' ? (
        <About back={() => show('agents')} update={state.update} />
      ) : view === 'options' && state.models ? (
        <Options view={state.models} back={() => show('agents')} />
      ) : view === 'setup' ? (
        <Setup rows={state.setup} back={() => show('agents')} loginItem={state.loginItem ?? null} destinations={state.banner.destinations} />
      ) : view === 'happening' ? (
        <Dashboard jobs={state.jobs} version={version} now={now} open={setJobId} />
      ) : view === 'chat' ? (
        <Chat />
      ) : view === 'cost' ? (
        <CostScreen usage={usageOf(state.banner.usage, now)} version={version} />
      ) : view === 'goals' && state.goals ? (
        goal ? (
          <GoalScreen goal={goal} back={() => setGoalId(null)} open={setJobId} />
        ) : (
          <Goals panel={state.goals} openGoal={setGoalId} />
        )
      ) : view === 'triage' && state.triageRuns ? (
        <TriageRun panel={state.triageRuns} open={setJobId} />
      ) : view === 'plans' ? (
        <Plans projects={state.projects} open={setJobId} openProject={openProject} {...(state.modelTags ? { tags: state.modelTags } : {})} />
      ) : (
        <Board state={state} now={now} open={setJobId} openProject={openProject} reload={load} openSetup={() => show('setup')} />
      )}
    </AccountHoldContext.Provider>
  );
}

// The desktop window's API is its preload's, handed to every screen through the provider, as NEURO hands over its own.
const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <ApiProvider api={window.workLoop}>
      <App />
    </ApiProvider>,
  );
