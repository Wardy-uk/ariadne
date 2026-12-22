// The board's screens for other hosts (NEURO's Agents page, H3): a job's card, Waiting on you, the job screen and the
// panel that answers a wait, with the pure view helpers they are drawn from. They take the host's API through
// <ApiProvider> (never `window.workLoop`), and need the stylesheet beside them (styles.css in the release package).
// Built into release/ariadne-screens by scripts/build-engine.mjs, with react and react-dom left to the host (>=18).

export { ApiProvider, NO_API, useApi, useHostWindow } from './renderer/apiContext.js';
export { AccountHoldContext } from './renderer/accountHold.js';
export { type AccountWait, accountWaits } from './setup.js';
export { CardMerge, JobCard, WaitingOnYou } from './renderer/Board.js';
export { ModelTagLine } from './renderer/ModelTagLine.js';
export { JobScreen } from './renderer/JobScreen.js';
export { WaitPanel } from './renderer/WaitPanel.js';
export { AddJob } from './renderer/AddJob.js';
export { QueuedStarts } from './renderer/QueuedStarts.js';
export { GoalScreen } from './renderer/GoalScreen.js';
export { Goals, GoalsDirField } from './renderer/Goals.js';
export { type GoalsPanel, goalRowsOf, goalsPanelOf, reorderIds, routeLayoutOf, servesLine } from './goals.js';
export {
  type BoardView,
  type CardState,
  type CardView,
  type ModelTag,
  type StripItem,
  type WaitItem,
  COLUMNS,
  STEP_NAMES,
  boardOf,
  cardState,
  formatDuration,
  modelTagOf,
  modelTagsOf,
  nowLine,
  stepsOf,
  waitItems,
  waitLabel,
} from './board.js';
export { displaySummary, displayTitle, itemTitle } from '../core/title.js';
export { waitsOnYou } from '../core/job.js';
export type { Job, PendingApproval, Wait } from '../core/job.js';
export type { AppState, Answer, JobDetails, WorkLoopApi } from './api.js';
export type { KnownRepo } from './request.js';
