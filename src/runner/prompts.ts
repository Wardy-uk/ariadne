// What each step's session is told. Minimal stand-ins: slice 3's method plugin holds the real instructions.
// What the runner relies on is fixed here: the handover folder, the two parsed lines, and question.md.

import type { ClaudeStep } from '../core/machine.js';
import { HANDOVER_DIR } from './worktree.js';

export interface PromptContext {
  request: string;
  ticketKey: string | null;
  baseCommit: string;
}

const H = HANDOVER_DIR;

const COMMON = [
  `You are one step of a job that the work-loop app runs as short headless sessions.`,
  `Handover files are in ${H}/ in this folder. Git ignores that folder: never commit it.`,
  `If you need something only Nick can answer, write the question to ${H}/question.md and end your turn at once.`,
  `Don't push, and don't open a PR: the app does that.`,
].join('\n');

function instructions(step: ClaudeStep, c: PromptContext): string {
  const request = `The request: ${c.request}${c.ticketKey ? ` (ticket ${c.ticketKey})` : ''}`;
  switch (step) {
    case 'understand':
      return [
        request,
        `Read what you need to understand it. Don't change any code.`,
        `Write ${H}/brief.md: what's wrong or wanted, and where.`,
        `End brief.md with one line, exactly "Visible change: yes" if a person will see the change, or "Visible change: no".`,
        `Write ${H}/done-when.md: how we'll know it's fixed, as checks a reviewer can make from the code and its tests.`,
        `The reviewer sees only done-when.md, the request and the diff, so put everything it needs to judge the change there.`,
      ].join('\n');
    case 'plan':
      return [
        request,
        `Read ${H}/brief.md. Write ${H}/plan.md: a short plan of the change. Don't change any code.`,
      ].join('\n');
    case 'build':
      return [
        request,
        `Read ${H}/brief.md, and ${H}/plan.md if it exists. Make the change, with tests where the repo has them.`,
        `Commit your work on this branch, or leave it uncommitted: the app commits what's left before the PR.`,
      ].join('\n');
    case 'fix':
      return [request, `Read ${H}/findings.md and work through its open findings.`].join('\n');
    case 'review':
      return [
        `You are an independent reviewer. You review for correctness only, not style.`,
        request,
        `Read ${H}/done-when.md: how we'll know it's fixed.`,
        `The change is everything since commit ${c.baseCommit}: \`git diff ${c.baseCommit}\`, plus untracked files.`,
        `Don't change any code. Write ${H}/findings.md: numbered findings, each marked open, with file and line.`,
        `End findings.md with one line, exactly "Open findings: N", where N is how many are open (0 if none).`,
      ].join('\n');
    case 'recheck':
      return [
        `You are an independent reviewer, re-checking fixes. You review for correctness only, not style.`,
        request,
        `Read ${H}/done-when.md (how we'll know it's fixed) and ${H}/findings.md (the findings so far, and any reply from the builder).`,
        `The change is everything since commit ${c.baseCommit}: \`git diff ${c.baseCommit}\`, plus untracked files.`,
        `For each finding, mark it cleared or still open. Only you clear a finding. Don't change any code.`,
        `Update the last line of findings.md to "Open findings: N", the count still open.`,
      ].join('\n');
  }
}

/**
 * The prompt for one run of a step. `question` is the text of question.md when the run answers it: then
 * `message` is Nick's answer. Otherwise `message` is the app's or Nick's extra input, if any.
 */
export function stepPrompt(step: ClaudeStep, c: PromptContext, message: string | null, question: string | null): string {
  const parts = [`Step: ${step}`, COMMON, instructions(step, c)];
  if (question !== null && message !== null) {
    parts.push(`You asked Nick:\n${question.trim()}\n\nNick's answer:\n${message}`);
  } else if (message !== null) {
    parts.push(`Message:\n${message}`);
  }
  return parts.join('\n\n');
}
