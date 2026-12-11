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
  start: (text, repoPath) => ipcRenderer.invoke(CHANNELS.start, text, repoPath),
  answer: (jobId, answer) => ipcRenderer.invoke(CHANNELS.answer, jobId, answer),
  approve: (approvalId, allow) => ipcRenderer.invoke(CHANNELS.approve, approvalId, allow),
  tell: (jobId, text) => ipcRenderer.invoke(CHANNELS.tell, jobId, text),
  details: (jobId) => ipcRenderer.invoke(CHANNELS.details, jobId),
  openInVsCode: (jobId) => ipcRenderer.invoke(CHANNELS.openInVsCode, jobId),
  openPr: (url) => ipcRenderer.invoke(CHANNELS.openPr, url),
  onChanged: (listener) => listen(CHANNELS.changed, listener),
  onShowJob: (listener) => listen(CHANNELS.showJob, listener),
};

contextBridge.exposeInMainWorld('workLoop', api);
