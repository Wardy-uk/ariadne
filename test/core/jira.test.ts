import { describe, expect, it } from 'vitest';
import { type JiraFacts, draftWrites } from '../../src/core/jira.js';
import { hasGap } from '../../src/core/job.js';

const me = { accountId: 'acc-nick', name: 'Nick Ward' };
const facts = (over: Partial<JiraFacts> = {}): JiraFacts => ({ me, nd: { key: 'ND-7', status: 'To Do', assigneeId: null }, nts: ['NT-9'], ...over });
const brief = (ws: ReturnType<typeof draftWrites>) => ws.map((w) => `${w.id} ${w.kind} ${w.ticket} ${w.value.split('\n')[0]}`);

describe('the Jira writes the app proposes', () => {
  it('on claim: assign ND and move it to In Progress, then an internal note on the NT and Worked on by Labs', () => {
    const ws = draftWrites('claim', facts(), null, '12/12');
    expect(brief(ws)).toEqual([
      'claim-1 assign ND-7 acc-nick',
      'claim-2 transition ND-7 In Progress',
      'claim-3 internal-note NT-9 Nick Ward (DevOps) has picked this up under ND-7 and is investigating the cause now. Next update by [day and time].',
      'claim-4 labs NT-9 yes',
    ]);
    expect(ws[2]?.value).toContain('(ARIADNE, 12/12: picked up by Nick Ward.)');
  });

  it('leaves out what is already so: ND already Nick\'s and in progress', () => {
    const ws = draftWrites('claim', facts({ nd: { key: 'ND-7', status: 'In Progress', assigneeId: 'acc-nick' } }), null, '12/12');
    expect(ws.map((w) => w.kind)).toEqual(['internal-note', 'labs']);
  });

  it('on the PR: ND to peer review, with the PR link as the transition\'s comment, and nothing on the NT', () => {
    const ws = draftWrites('pr', facts({ nd: { key: 'ND-7', status: 'In Progress', assigneeId: 'acc-nick' } }), 'https://x/pr/1', '12/12');
    expect(ws).toEqual([
      { id: 'pr-1', ticket: 'ND-7', kind: 'transition', value: 'To Peer Review', comment: 'PR for review: https://x/pr/1', title: 'Move ND-7 to To Peer Review' },
    ]);
  });

  it('on merge: the NT notes first, ND to Done last', () => {
    const ws = draftWrites('merged', facts({ nd: { key: 'ND-7', status: 'To Peer Review', assigneeId: 'acc-nick' } }), 'https://x/pr/1', '12/12');
    expect(ws.map((w) => `${w.kind} ${w.ticket}`)).toEqual(['internal-note NT-9', 'labs NT-9', 'transition ND-7']);
    expect(ws[0]?.value).toContain('merged by Nick Ward under ND-7: https://x/pr/1');
  });

  it('for an NT ticket job, writes only notes; for any other ticket, nothing', () => {
    expect(draftWrites('claim', facts({ nd: null, nts: ['NT-9'] }), null, '12/12').map((w) => w.kind)).toEqual(['internal-note', 'labs']);
    expect(draftWrites('claim', facts({ nd: null, nts: [] }), null, '12/12')).toEqual([]);
  });

  it('puts the gaps only Nick can fill in square brackets, so the draft is not approvable as it stands', () => {
    for (const moment of ['claim', 'merged'] as const) {
      const note = draftWrites(moment, facts(), 'https://x/pr/1', '12/12').find((w) => w.kind === 'internal-note');
      expect(hasGap(note?.value ?? '')).toBe(true);
    }
    expect(hasGap('Next update by Friday 16:00.')).toBe(false);
  });
});

describe('a finding (an Answer): what the app proposes to write', () => {
  const finding = 'Summary: 42 members\n\n## Asked\nHow many?\n\n## Suggested reply\nThere are 42.';

  it('on an ND ticket: an ordinary comment first, the exact finding text, then an internal note and Labs on each linked NT', () => {
    const ws = draftWrites('finding', facts(), null, '14/12', finding);
    expect(ws.map((w) => `${w.id} ${w.kind} ${w.ticket}`)).toEqual(['finding-1 comment ND-7', 'finding-2 internal-note NT-9', 'finding-3 labs NT-9']);
    expect(ws[0]).toMatchObject({ value: finding, title: 'Post as comment on ND-7' });
    expect(ws[1]?.value).toBe(finding);
  });

  it('on an NT ticket, or for any NT: only an internal note and Labs, never a comment', () => {
    for (const f of [facts({ nd: null, nts: ['NT-9'] }), facts({ nts: ['NT-9', 'NT-10'] })]) {
      const ws = draftWrites('finding', f, null, '14/12', finding);
      expect(ws.filter((w) => w.ticket.startsWith('NT-')).every((w) => w.kind === 'internal-note' || w.kind === 'labs')).toBe(true);
      expect(ws.filter((w) => w.kind === 'comment').map((w) => w.ticket)).toEqual(f.nd ? ['ND-7'] : []);
    }
  });

  it('writes nothing with no finding text, nothing for a ticket neither ND nor NT, and never a transition or assignment', () => {
    expect(draftWrites('finding', facts(), null, '14/12', null)).toEqual([]);
    expect(draftWrites('finding', facts(), null, '14/12', '   ')).toEqual([]);
    expect(draftWrites('finding', facts({ nd: null, nts: [] }), null, '14/12', finding)).toEqual([]);
    expect(draftWrites('finding', facts(), null, '14/12', finding).some((w) => w.kind === 'transition' || w.kind === 'assign')).toBe(false);
  });

  it('the suggested customer reply stays text in the finding: no write is addressed to a customer', () => {
    const ws = draftWrites('finding', facts(), null, '14/12', finding);
    // Every write is on ND or an NT as a comment, an internal note or a field: nothing sends a customer anything.
    expect(ws.every((w) => ['comment', 'internal-note', 'labs'].includes(w.kind))).toBe(true);
  });
});

describe('a part of a ticket split across repos (done-when 5 and 6)', () => {
  const nd = (status: string, assigneeId: string | null) => facts({ nd: { key: 'ND-7', status, assigneeId } });

  it('drafts the claim only when claim is true; with claim: false nothing, and the default is as it was', () => {
    expect(draftWrites('claim', facts(), null, '12/12', null, { claim: false, resolve: true })).toEqual([]);
    expect(draftWrites('claim', facts(), null, '12/12', null, { claim: true, resolve: false }).map((w) => w.kind)).toEqual(['assign', 'transition', 'internal-note', 'labs']);
    expect(draftWrites('claim', facts(), null, '12/12', null, { claim: true, resolve: true })).toEqual(draftWrites('claim', facts(), null, '12/12'));
  });

  it('drafts the merged writes only when resolve is true; with resolve: false nothing', () => {
    const f = nd('To Peer Review', 'acc-nick');
    expect(draftWrites('merged', f, 'https://x/pr/1', '12/12', null, { claim: true, resolve: false })).toEqual([]);
    expect(draftWrites('merged', f, 'https://x/pr/1', '12/12', null, { claim: false, resolve: true }).map((w) => w.kind)).toEqual(['internal-note', 'labs', 'transition']);
    expect(draftWrites('merged', f, 'https://x/pr/1', '12/12', null, { claim: true, resolve: true })).toEqual(draftWrites('merged', f, 'https://x/pr/1', '12/12'));
  });

  it('leaves the PR moment, and a finding, each part\'s own, whatever the parts say', () => {
    const none = { claim: false, resolve: false };
    const f = nd('In Progress', 'acc-nick');
    expect(draftWrites('pr', f, 'https://x/pr/1', '12/12', null, none)).toEqual(draftWrites('pr', f, 'https://x/pr/1', '12/12'));
    expect(draftWrites('finding', f, null, '12/12', 'Found it', none)).toEqual(draftWrites('finding', f, null, '12/12', 'Found it'));
  });

  it('a later part\'s PR drafts no move, because ND is already in that status', () => {
    expect(draftWrites('pr', nd('To Peer Review', 'acc-nick'), 'https://x/pr/2', '12/12')).toEqual([]);
  });
});
