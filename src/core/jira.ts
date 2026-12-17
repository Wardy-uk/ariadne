// What the app proposes to write to Jira, and when: the t2 rules in the design note, as code. Pure: the runner reads
// the facts and makes each write only once Nick approves it on the card.
// - ND is DevOps's: on claim, assign to Nick and move to In Progress; on the PR, move to peer review with the PR
//   link as the transition's comment; on merge, move to Done.
// - NT is Customer Care's: internal notes only, when work is picked up and when the fix is merged. Each follows the
//   golden rules (a named owner, what is happening, a specific time), and a gap only Nick can fill is in square
//   brackets, so the card can't approve it until he does. Every NT written to gets Worked on by Labs = yes.
// - Per ticket the order is notes first, a transition last.

import type { JiraMoment, JiraWrite } from './job.js';
import { isTfsCreatePrLink } from './tfs.js';

export interface JiraFacts {
  me: { accountId: string; name: string };
  /** The ND ticket as it stands, when the job's ticket is an ND one. */
  nd: { key: string; status: string; assigneeId: string | null } | null;
  /** The NT tickets to keep informed: those linked to the ND ticket, or the job's own ticket if it is an NT one. */
  nts: string[];
}

export type DraftWrite = Omit<JiraWrite, 'state' | 'result'>;

/** ND's statuses at each moment. */
export const ND_STATUS = { claim: 'In Progress', pr: 'To Peer Review', merged: 'Done' } as const;

/**
 * `finding`: the text of finding.md, for the `finding` moment only (an Answer). On an ND ticket it is an ordinary comment
 * (ND has no customer access, so every comment there is internal); on each NT, which is customer-facing, only an
 * internal note (read back as internal by the runner) and Worked on by Labs. Never a public comment on an NT, and
 * nothing here sends the customer anything: the suggested reply stays text in the finding for a person to copy.
 *
 * `parts`: for a job that is one part of a ticket split across repos (project.ts `partsPlan`). `claim: false` drafts
 * nothing for the claim (another part has started, so the ticket is already claimed); `resolve: false` drafts nothing
 * for the merge (another part hasn't merged, so the ticket isn't done). The PR moment is each part's own. The default
 * is both, so a ticket that isn't split drafts exactly what it always did.
 */
export function draftWrites(
  moment: JiraMoment,
  facts: JiraFacts,
  prUrl: string | null,
  today: string,
  finding: string | null = null,
  parts: { claim: boolean; resolve: boolean } = { claim: true, resolve: true },
): DraftWrite[] {
  if ((moment === 'claim' && !parts.claim) || (moment === 'merged' && !parts.resolve)) return [];
  const { me, nd } = facts;
  const out: Omit<DraftWrite, 'id'>[] = [];
  const nt = (note: string, done: string): void => {
    for (const key of facts.nts) {
      out.push({ ticket: key, kind: 'internal-note', value: `${note}\n\n(ARIADNE, ${today}: ${done}.)`, comment: null, title: `Internal note on ${key}` });
      out.push({ ticket: key, kind: 'labs', value: 'yes', comment: null, title: `Worked on by Labs = yes on ${key}` });
    }
  };
  const move = (status: string, comment: string | null): void => {
    if (nd && nd.status.toLowerCase() !== status.toLowerCase()) {
      out.push({ ticket: nd.key, kind: 'transition', value: status, comment, title: `Move ${nd.key} to ${status}` });
    }
  };
  const under = nd ? ` under ${nd.key}` : '';

  switch (moment) {
    case 'finding': {
      if (finding === null || finding.trim() === '') break;
      if (nd) out.push({ ticket: nd.key, kind: 'comment', value: finding.trim(), comment: null, title: `Post as comment on ${nd.key}` });
      for (const key of facts.nts) {
        out.push({ ticket: key, kind: 'internal-note', value: finding.trim(), comment: null, title: `Internal note on ${key}` });
        out.push({ ticket: key, kind: 'labs', value: 'yes', comment: null, title: `Worked on by Labs = yes on ${key}` });
      }
      break;
    }
    case 'claim':
      if (nd && nd.assigneeId !== me.accountId) {
        out.push({ ticket: nd.key, kind: 'assign', value: me.accountId, comment: null, title: `Assign ${nd.key} to ${me.name}` });
      }
      move(ND_STATUS.claim, null);
      nt(`${me.name} (DevOps) has picked this up${under} and is investigating the cause now. Next update by [day and time].`, `picked up by ${me.name}`);
      break;
    // On an on-premises TFS where ARIADNE couldn't make the PR, the link is TFS's create-PR page for the pushed branch,
    // not a PR: said so, and left out of the note on the merge (by then it only makes a new PR). A PR ARIADNE made on TFS
    // has its own link and is worded as any PR's.
    case 'pr':
      move(ND_STATUS.pr, prUrl ? (isTfsCreatePrLink(prUrl) ? `Branch pushed to TFS for review: ${prUrl}` : `PR for review: ${prUrl}`) : null);
      break;
    case 'merged': {
      const link = prUrl && !isTfsCreatePrLink(prUrl) ? `: ${prUrl}` : '';
      nt(`The fix for this has been merged by ${me.name}${under}${link}. It reaches customers with [release and date].`, `fix merged by ${me.name}`);
      move(ND_STATUS.merged, null);
      break;
    }
  }
  return out.map((w, i) => ({ ...w, id: `${moment}-${i + 1}` }));
}
