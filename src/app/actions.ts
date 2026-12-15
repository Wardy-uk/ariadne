// Nick's answers, as the window's clicks make them: one path, shared by the IPC handlers in main.ts and the phone
// (phone.ts), so every rule the window's Yes, Approve or switch goes through holds for an answer from NEURO too.
// No Electron here: main.ts wires it to ipcMain, and the tests call it directly.

import type { Projects } from '../runner/projects.js';
import type { Runner } from '../runner/runner.js';
import { ANSWERS, type Answer } from './api.js';

export interface WindowActionDeps {
  runner: Pick<Runner, 'dispatch' | 'answerApproval' | 'markMerged' | 'mergeNow' | 'mergeWhenReady'> & Partial<Pick<Runner, 'restartNow'>>;
  projects: Pick<Projects, 'setKeepGoing'>;
  /**
   * Who Carry on anyway is recorded as: the Jira account confirmed on Setup, else "you". The window's `by` is never
   * taken: the app says who answered.
   */
  who?: () => string;
}

export interface WindowActions {
  /** A job's card answer (`CHANNELS.answer`). Returns why it doesn't apply, or null. */
  answer(jobId: string, answer: unknown): Promise<string | null> | string | null;
  /** An approval card's Yes or No (`CHANNELS.approve`). */
  approve(approvalId: string, allow: boolean): string | null;
  /** A project's keep going switch (`CHANNELS.projectKeepGoing`). */
  keepGoing(name: string, on: boolean): string | null;
  /**
   * Restart now on a held restart, after the window's one question naming each step it stops (`CHANNELS.restartNow`).
   * Returns why not, or null.
   */
  restartNow(jobId: string): string | null;
}

export function windowActions({ runner, projects, who }: WindowActionDeps): WindowActions {
  return {
    answer(jobId, answer) {
      const a = answer as Answer | null;
      if (!a || typeof a !== 'object' || !(ANSWERS as readonly string[]).includes(a.type)) return 'not an answer the window may send';
      // "It is merged" is taken only after a fresh read of whether the PR can merge.
      if (a.type === 'PrMerged') return runner.markMerged(jobId);
      // Merge reads the PR fresh, merges only if that reading is safe, and waits for gh to say how it went.
      if (a.type === 'MergePr') return runner.mergeNow(jobId);
      if (a.type === 'MergeWhenReady') return runner.mergeWhenReady(jobId, a.on === true);
      if (a.type === 'SizeCarryOn') return runner.dispatch(jobId, { type: 'SizeCarryOn', by: who?.() ?? 'you' });
      // "I ran this" is recorded under the confirmed account's name, never the window's.
      if (a.type === 'DataRan') return runner.dispatch(jobId, { type: 'DataRan', result: typeof a.result === 'string' ? a.result : '', by: who?.() ?? 'you' });
      return runner.dispatch(jobId, a);
    },
    approve(approvalId, allow) {
      return runner.answerApproval(approvalId, allow);
    },
    // Keep going is turned on only by Nick: his switch in the window, or his tap on the phone.
    keepGoing(name, on) {
      return projects.setKeepGoing(name, on);
    },
    restartNow(jobId) {
      return runner.restartNow ? runner.restartNow(jobId) : 'Restart now runs only in the app';
    },
  };
}
