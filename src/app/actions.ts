// Nick's answers, as the window's clicks make them: one path, shared by the IPC handlers in main.ts and the phone
// (phone.ts), so every rule the window's Yes, Approve or switch goes through holds for an answer from NEURO too.
// No Electron here: main.ts wires it to ipcMain, and the tests call it directly.

import { currentPhase, openProjectsOf } from '../core/project.js';
import type { PlannedDraft } from '../core/workitem.js';
import type { Projects } from '../runner/projects.js';
import type { Runner } from '../runner/runner.js';
import { ANSWERS, type Answer } from './api.js';

/**
 * What the phone's add-job did: the planned id it took in the project (named as filed), or why it was refused, with the
 * project's name when there is one, for the activity line.
 */
export type AddJobResult = { added: string; project: string } | { refused: string; project: string | null };

export interface WindowActionDeps {
  runner: Pick<Runner, 'dispatch' | 'answerApproval' | 'markMerged' | 'mergeNow' | 'mergeWhenReady'> & Partial<Pick<Runner, 'restartNow' | 'askQuestions' | 'mergeAll'>>;
  projects: Pick<Projects, 'setKeepGoing' | 'start' | 'add' | 'views'> & Partial<Pick<Projects, 'addFollowUp'>>;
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
   * Start on a project's planned job, from the phone: `Projects.start`, the one implementation the window's button
   * (`CHANNELS.projectStart`, which also has Start anyway) and `ctl start` reach too. Never Start anyway. Returns why
   * not, or null once the job is added.
   */
  projectStart(name: string, plannedId: string): Promise<string | null>;
  /**
   * Plan a job in an open project, from the phone: `Projects.add`, the code behind the window's Add a job, into the
   * project's current phase. It only adds a planned job (offered, never started here) and changes no other job. Refused
   * for an unknown or closed project, or one with no phase yet; every other check is `addPlanned`'s.
   */
  addJob(name: string, draft: PlannedDraft): AddJobResult;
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
      // A job across repos marks one repo's PR merged: the window names it (MR8); the primary's is none.
      if (a.type === 'PrMerged') return runner.markMerged(jobId, typeof a.repo === 'string' && a.repo !== '' ? a.repo : null);
      // Merge all (MR8): the runner reads every PR fresh and supplies the repos' names and the owner's order itself; the window sends only the press.
      if (a.type === 'MergeAll') return runner.mergeAll ? runner.mergeAll(jobId) : 'Merge all runs only in the app';
      // Merge reads the PR fresh, merges only if that reading is safe, and waits for gh to say how it went.
      if (a.type === 'MergePr') return runner.mergeNow(jobId);
      if (a.type === 'MergeWhenReady') return runner.mergeWhenReady(jobId, a.on === true);
      if (a.type === 'SizeCarryOn') return runner.dispatch(jobId, { type: 'SizeCarryOn', by: who?.() ?? 'you' });
      // A Partial job: Accept as complete is recorded under the app's account name, never the window's. Add follow-up makes the one
      // planned item first (refused for a job already decided, so a second press adds nothing), then records it as the decision.
      if (a.type === 'PartialAccepted') return runner.dispatch(jobId, { type: 'PartialAccepted', by: who?.() ?? 'you' });
      if (a.type === 'AddFollowUp') {
        if (!projects.addFollowUp) return 'Add follow-up runs only in the app';
        const made = projects.addFollowUp(jobId);
        if ('refused' in made) return made.refused;
        return runner.dispatch(jobId, { type: 'FollowUpAdded', by: who?.() ?? 'you', id: made.id });
      }
      // A finding's question is answered only here, by Nick's click: `by` is the app's, and only the choice and his words are kept.
      if (a.type === 'FindingQuestionAnswered') {
        const choice = a.choice === 'take' ? 'take' : 'answer';
        return runner.dispatch(jobId, { type: 'FindingQuestionAnswered', choice, text: typeof a.text === 'string' ? a.text : '', by: who?.() ?? 'you' });
      }
      // Ask me these: the runner reads the finding; whatever else the window sent is dropped.
      if (a.type === 'AskQuestions') return runner.askQuestions ? runner.askQuestions(jobId) : 'Ask me these runs only in the app';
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
    projectStart(name, plannedId) {
      return projects.start(name, plannedId, false);
    },
    addJob(name, draft) {
      const views = projects.views().projects;
      const want = name.trim().toLowerCase();
      const view = views.find((v) => v.name === name) ?? views.find((v) => v.name.toLowerCase() === want);
      if (!view) return { refused: `no project called ${name}`, project: null };
      if (!openProjectsOf([view]).length) return { refused: `${view.name} is closed: every job in it has merged`, project: view.name };
      const phase = currentPhase(view);
      if (!phase) return { refused: `${view.name} has no phase yet: plan its first phase on the laptop`, project: view.name };
      let id: string | undefined;
      const said = projects.add(view.name, phase.name, [draft], (ids) => (id = ids[0]), true);
      if (said !== null) return { refused: said, project: view.name };
      return id === undefined ? { refused: `${view.name}: the job was not added`, project: view.name } : { added: id, project: view.name };
    },
    restartNow(jobId) {
      return runner.restartNow ? runner.restartNow(jobId) : 'Restart now runs only in the app';
    },
  };
}
