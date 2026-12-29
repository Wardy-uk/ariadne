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
 * `verdict`: the same `finding` argument carries a triage's verdict text. A triage of an ND ticket gets ONE comment on it (its linked
 * NTs are not written to); a triage of an NT ticket (facts `nd: null`, `nts: [key]`) gets one internal note on it. There is no Worked
 * on by Labs, assign or transition (a triage never claims its ticket), and `parts` and `prLinks` are ignored.
 *
 * `parts`: for a job that is one part of a ticket split across repos (project.ts `partsPlan`). `claim: false` drafts
 * nothing for the claim (another part has started, so the ticket is already claimed); `resolve: false` drafts nothing
 * for the merge (another part hasn't merged, so the ticket isn't done). The PR moment is each part's own. The default
 * is both, so a ticket that isn't split drafts exactly what it always did.
 *
 * `prLinks`: for a job across repos (docs/multi-repo.md, "Jira once"), every repo's PR link in merge order; null for any other job,
 * which drafts exactly what it always did. The PR moment is then ONE write for the whole job (the transition's comment, or a comment
 * when the ticket is already in review) listing every link; the merged note lists them too. Never a write per repo. A multi-repo job's
 * merged moment is only ever asked for by the machine once the last repo is merged and deployed (`finishChain`).
 */
export function draftWrites(
  moment: JiraMoment,
  facts: JiraFacts,
  prUrl: string | null,
  today: string,
  finding: string | null = null,
  parts: { claim: boolean; resolve: boolean } = { claim: true, resolve: true },
  prLinks: readonly string[] | null = null,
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
    // A triage's verdict (core/triage.ts `verdictComment`): one comment on the ND, one internal note on each NT, nothing else.
    // Never a claim, an assign, a transition or Worked on by Labs: a triage doesn't take the ticket.
    case 'verdict': {
      if (finding === null || finding.trim() === '') break;
      if (nd) out.push({ ticket: nd.key, kind: 'comment', value: finding.trim(), comment: null, title: `Post as comment on ${nd.key}` });
      // A triage is of one ticket: an ND's linked NTs are not written to, only an NT that is itself the triaged ticket.
      else for (const key of facts.nts) out.push({ ticket: key, kind: 'internal-note', value: finding.trim(), comment: null, title: `Internal note on ${key}` });
      break;
    }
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
      if (prLinks !== null && prLinks.length > 0) {
        // A job across repos: one comment naming every PR, in merge order. The transition carries it; a ticket already in review gets
        // the same text as a comment (ND only: `nd` is only ever an ND ticket), so the links are never left out.
        const text = `PRs for review, in merge order:\n${prLinks.map((l, i) => `${i + 1}. ${isTfsCreatePrLink(l) ? `${l} (branch pushed to TFS: make the PR here)` : l}`).join('\n')}`;
        const before = out.length;
        move(ND_STATUS.pr, text);
        if (nd && out.length === before) out.push({ ticket: nd.key, kind: 'comment', value: text, comment: null, title: `Post the PR links as a comment on ${nd.key}` });
        break;
      }
      move(ND_STATUS.pr, prUrl ? (isTfsCreatePrLink(prUrl) ? `Branch pushed to TFS for review: ${prUrl}` : `PR for review: ${prUrl}`) : null);
      break;
    case 'merged': {
      const links = prLinks === null ? [] : prLinks.filter((l) => !isTfsCreatePrLink(l));
      const link =
        prLinks !== null
          ? links.length > 0 ? ` (${links.length === 1 ? 'PR' : `${links.length} PRs, in merge order`}: ${links.join(', ')})` : ''
          : prUrl && !isTfsCreatePrLink(prUrl) ? `: ${prUrl}` : '';
      nt(`The fix for this has been merged by ${me.name}${under}${link}. It reaches customers with [release and date].`, `fix merged by ${me.name}`);
      move(ND_STATUS.merged, null);
      break;
    }
  }
  return out.map((w, i) => ({ ...w, id: `${moment}-${i + 1}` }));
}
