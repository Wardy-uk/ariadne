// The window's only way to the app: a small API on window.workLoop. Bundled to CommonJS (dist/app/preload.cjs),
// as sandboxed preloads must be.

import { contextBridge, ipcRenderer } from 'electron';
import { CHANNELS, type WorkLoopApi } from './api.js';

const listen = <A extends unknown[]>(channel: string, listener: (...args: A) => void): (() => void) => {
  const wrapped = (_e: unknown, ...args: unknown[]): void => listener(...(args as A));
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
};

const api: WorkLoopApi = {
  state: () => ipcRenderer.invoke(CHANNELS.state),
  start: (text, repoPath, ticket, hard) => ipcRenderer.invoke(CHANNELS.start, text, repoPath, ticket, hard),
  startNewRepo: (text, spec, hard) => ipcRenderer.invoke(CHANNELS.startNewRepo, text, spec, hard),
  createProject: (name, goal, brief, note) => ipcRenderer.invoke(CHANNELS.createProject, name, goal, brief, note),
  planNextPhase: (project, brief, note) => ipcRenderer.invoke(CHANNELS.planNextPhase, project, brief, note),
  pickBrief: () => ipcRenderer.invoke(CHANNELS.pickBrief),
  answer: (jobId, answer) => ipcRenderer.invoke(CHANNELS.answer, jobId, answer),
  approve: (approvalId, allow) => ipcRenderer.invoke(CHANNELS.approve, approvalId, allow),
  tell: (jobId, text) => ipcRenderer.invoke(CHANNELS.tell, jobId, text),
  details: (jobId) => ipcRenderer.invoke(CHANNELS.details, jobId),
  dashboard: (since) => ipcRenderer.invoke(CHANNELS.dashboard, since),
  openSession: (jobId) => ipcRenderer.invoke(CHANNELS.openSession, jobId),
  openFolder: (jobId) => ipcRenderer.invoke(CHANNELS.openFolder, jobId),
  cancel: (jobId) => ipcRenderer.invoke(CHANNELS.cancel, jobId),
  openPr: (url) => ipcRenderer.invoke(CHANNELS.openPr, url),
  mergeQuestion: (jobId, whenChecksPass) => ipcRenderer.invoke(CHANNELS.mergeQuestion, jobId, whenChecksPass),
  openDeployLog: (jobId) => ipcRenderer.invoke(CHANNELS.openDeployLog, jobId),
  restartNow: (jobId) => ipcRenderer.invoke(CHANNELS.restartNow, jobId),
  upNextRefresh: () => ipcRenderer.invoke(CHANNELS.upNextRefresh),
  upNextStart: (key, repoPath, remember) => ipcRenderer.invoke(CHANNELS.upNextStart, key, repoPath, remember),
  upNextSkip: (key) => ipcRenderer.invoke(CHANNELS.upNextSkip, key),
  upNextNotMine: (key) => ipcRenderer.invoke(CHANNELS.upNextNotMine, key),
  upNextAllowOthers: () => ipcRenderer.invoke(CHANNELS.upNextAllowOthers),
  addRepo: (url, kind, parent) => ipcRenderer.invoke(CHANNELS.addRepo, url, kind, parent),
  investigateStart: (jobId, repoPath) => ipcRenderer.invoke(CHANNELS.investigateStart, jobId, repoPath),
  pickFolder: () => ipcRenderer.invoke(CHANNELS.pickFolder),
  registerRepo: (folder, kind) => ipcRenderer.invoke(CHANNELS.registerRepo, folder, kind),
  openRepoTerminal: (path) => ipcRenderer.invoke(CHANNELS.openRepoTerminal, path),
  about: () => ipcRenderer.invoke(CHANNELS.about),
  projectStart: (project, plannedId, anyway) => ipcRenderer.invoke(CHANNELS.projectStart, project, plannedId, anyway),
  projectSkip: (project, plannedId) => ipcRenderer.invoke(CHANNELS.projectSkip, project, plannedId),
  projectKeepGoing: (project, on) => ipcRenderer.invoke(CHANNELS.projectKeepGoing, project, on),
  projectMove: (project, plannedId, move, confirmed) => ipcRenderer.invoke(CHANNELS.projectMove, project, plannedId, move, confirmed),
  projectAdd: (project, phase, drafts) => ipcRenderer.invoke(CHANNELS.projectAdd, project, phase, drafts),
  workItemsFind: (query) => ipcRenderer.invoke(CHANNELS.workItemsFind, query),
  workItemsRead: (keys) => ipcRenderer.invoke(CHANNELS.workItemsRead, keys),
  projectSetSearch: (project, search) => ipcRenderer.invoke(CHANNELS.projectSetSearch, project, search),
  savedSearchesRefresh: () => ipcRenderer.invoke(CHANNELS.savedSearchesRefresh),
  setupCheck: (tool) => ipcRenderer.invoke(CHANNELS.setupCheck, tool),
  setupInstall: (tool) => ipcRenderer.invoke(CHANNELS.setupInstall, tool),
  setupSignIn: (tool) => ipcRenderer.invoke(CHANNELS.setupSignIn, tool),
  setupConfirm: (tool, id) => ipcRenderer.invoke(CHANNELS.setupConfirm, tool, id),
  setupSwitch: (tool) => ipcRenderer.invoke(CHANNELS.setupSwitch, tool),
  feedbackScreenshot: () => ipcRenderer.invoke(CHANNELS.feedbackScreenshot),
  dropFeedbackScreenshot: (id) => ipcRenderer.invoke(CHANNELS.dropFeedbackScreenshot, id),
  sendFeedback: (input) => ipcRenderer.invoke(CHANNELS.sendFeedback, input),
  updateCheck: () => ipcRenderer.invoke(CHANNELS.updateCheck),
  updateRestart: () => ipcRenderer.invoke(CHANNELS.updateRestart),
  openUpdateLog: () => ipcRenderer.invoke(CHANNELS.openUpdateLog),
  setLoginItem: (on) => ipcRenderer.invoke(CHANNELS.setLoginItem, on),
  saveModels: (settings) => ipcRenderer.invoke(CHANNELS.saveModels, settings),
  savePause: (minutes) => ipcRenderer.invoke(CHANNELS.savePause, minutes),
  chatState: () => ipcRenderer.invoke(CHANNELS.chatState),
  chatSend: (text) => ipcRenderer.invoke(CHANNELS.chatSend, text),
  chatNew: () => ipcRenderer.invoke(CHANNELS.chatNew),
  costView: (period) => ipcRenderer.invoke(CHANNELS.costView, period),
  goalsRank: (ids) => ipcRenderer.invoke(CHANNELS.goalsRank, ids),
  goalsConfirm: (id) => ipcRenderer.invoke(CHANNELS.goalsConfirm, id),
  goalsSetDir: (path) => ipcRenderer.invoke(CHANNELS.goalsSetDir, path),
  onChanged: (listener) => listen(CHANNELS.changed, listener),
  onShowJob: (listener) => listen(CHANNELS.showJob, listener),
  onShowAbout: (listener) => listen(CHANNELS.showAbout, listener),
  onShowSetup: (listener) => listen(CHANNELS.showSetup, listener),
};

contextBridge.exposeInMainWorld('workLoop', api);
