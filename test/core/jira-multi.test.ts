// MR9, Jira once, in the drafting: for a job across repos `draftWrites` makes ONE set of writes for the one ticket, with every PR link in
// merge order, and for every other job it drafts exactly what it always did (`prLinks` null, and the old text pinned below).

import { describe, expect, it } from 'vitest';
import { type JiraFacts, draftWrites } from '../../src/core/jira.js';

const A = 'https://github.com/example/alpha/pull/11';
const B = 'https://github.com/example/beta/pull/12';
const C = 'https://github.com/example/gamma/pull/13';
const TFS_C = 'https://tfs.example.test/DefaultCollection/proj/_git/gamma/pullrequestcreate?sourceRef=work-loop%2Fjob-1&targetRef=main';
const ME = { accountId: 'acc-me', name: 'Pilot' };
const TODAY = '24/12';

const facts = (over: Partial<NonNullable<JiraFacts['nd']>> = {}, nts: string[] = ['NT-5']): JiraFacts => ({
  me: ME,
  nd: { key: 'ND-7', status: 'In Progress', assigneeId: ME.accountId, ...over },
  nts,
});

describe('a single-repo job drafts exactly what it always did', () => {
  it('the PR moment: one transition whose comment is the one link, in the old words (and the same with prLinks null)', () => {
    const old = draftWrites('pr', facts(), A, TODAY);
    expect(old).toEqual([{ id: 'pr-1', ticket: 'ND-7', kind: 'transition', value: 'To Peer Review', comment: `PR for review: ${A}`, title: 'Move ND-7 to To Peer Review' }]);
    expect(draftWrites('pr', facts(), A, TODAY, null, { claim: true, resolve: true }, null)).toEqual(old);
    expect(draftWrites('pr', facts(), TFS_C, TODAY)[0]?.comment).toBe(`Branch pushed to TFS for review: ${TFS_C}`);
  });

  it('the merged moment: the NT note with the one link, then Labs, then the transition to Done', () => {
    const w = draftWrites('merged', facts(), A, TODAY);
    expect(w.map((x) => x.kind)).toEqual(['internal-note', 'labs', 'transition']);
    expect(w[0]?.value).toBe(`The fix for this has been merged by Pilot under ND-7: ${A}. It reaches customers with [release and date].\n\n(ARIADNE, 24/12: fix merged by Pilot.)`);
    expect(draftWrites('merged', facts(), A, TODAY, null, { claim: true, resolve: true }, null)).toEqual(w);
    // A TFS create-PR link is still left out of the note.
    expect(draftWrites('merged', facts(), TFS_C, TODAY)[0]?.value).toContain('merged by Pilot under ND-7. It reaches');
  });

  it('the claim and the finding are untouched by links', () => {
    const claim = draftWrites('claim', facts({ status: 'To Do', assigneeId: null }), null, TODAY);
    expect(claim.map((x) => x.kind)).toEqual(['assign', 'transition', 'internal-note', 'labs']);
    expect(draftWrites('claim', facts({ status: 'To Do', assigneeId: null }), null, TODAY, null, { claim: true, resolve: true }, [A, B, C])).toEqual(claim);
    expect(draftWrites('finding', facts(), null, TODAY, 'It is the cache.').map((x) => x.kind)).toEqual(['comment', 'internal-note', 'labs']);
  });
});

describe('a job across repos: Jira once', () => {
  it('the PR moment is ONE write for the ticket, a transition whose comment names all three links in order', () => {
    const w = draftWrites('pr', facts(), A, TODAY, null, { claim: true, resolve: true }, [A, B, C]);
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ id: 'pr-1', ticket: 'ND-7', kind: 'transition', value: 'To Peer Review' });
    const comment = w[0]?.comment ?? '';
    expect(comment).toBe(`PRs for review, in merge order:\n1. ${A}\n2. ${B}\n3. ${C}`);
    expect(comment.indexOf(A)).toBeLessThan(comment.indexOf(B));
    expect(comment.indexOf(B)).toBeLessThan(comment.indexOf(C));
  });

  it('a ticket already in review gets the same list as ONE comment, so the links are never left out; an NT-only job writes nothing', () => {
    const w = draftWrites('pr', facts({ status: 'To Peer Review' }), A, TODAY, null, { claim: true, resolve: true }, [A, B, C]);
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ ticket: 'ND-7', kind: 'comment', comment: null });
    expect(w[0]?.value).toBe(`PRs for review, in merge order:\n1. ${A}\n2. ${B}\n3. ${C}`);
    expect(draftWrites('pr', { me: ME, nd: null, nts: ['NT-5'] }, A, TODAY, null, { claim: true, resolve: true }, [A, B, C])).toEqual([]);
  });

  it('a TFS repo whose PR ARIADNE could not make is worded as the branch pushed, with its link', () => {
    const w = draftWrites('pr', facts(), A, TODAY, null, { claim: true, resolve: true }, [A, B, TFS_C]);
    expect(w[0]?.comment).toContain(`3. ${TFS_C} (branch pushed to TFS: make the PR here)`);
  });

  it('the merged moment is one set: one NT note naming every PR, Labs, and ND to Done; no card per repo', () => {
    const w = draftWrites('merged', facts(), A, TODAY, null, { claim: true, resolve: true }, [A, B, C]);
    expect(w.map((x) => x.kind)).toEqual(['internal-note', 'labs', 'transition']);
    expect(w[0]?.value).toContain(`under ND-7 (3 PRs, in merge order: ${A}, ${B}, ${C}). It reaches customers`);
    expect(w[2]).toMatchObject({ ticket: 'ND-7', value: 'Done' });
    expect(draftWrites('merged', facts({}, ['NT-5', 'NT-6']), A, TODAY, null, undefined, [A, B, C]).filter((x) => x.kind === 'transition')).toHaveLength(1);
  });

  it('the claim is the ordinary one, once: the same writes whatever the links', () => {
    const w = draftWrites('claim', facts({ status: 'To Do', assigneeId: null }), null, TODAY, null, { claim: true, resolve: true }, [A, B, C]);
    expect(w.map((x) => x.id)).toEqual(['claim-1', 'claim-2', 'claim-3', 'claim-4']);
    expect(w.filter((x) => x.kind === 'assign' || x.kind === 'transition')).toHaveLength(2);
  });

  it("D36's parts logic is untouched: a part that is not the first claims nothing, and one that is not the last resolves nothing, links or not", () => {
    const parts = { claim: false, resolve: false };
    expect(draftWrites('claim', facts(), null, TODAY, null, parts, [A, B, C])).toEqual([]);
    expect(draftWrites('merged', facts(), A, TODAY, null, parts, [A, B, C])).toEqual([]);
    // The PR moment is each part's own.
    expect(draftWrites('pr', facts(), A, TODAY, null, parts, [A, B, C])).toHaveLength(1);
  });
});
