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
    expect(ws[2]?.value).toContain('(Work loop, 12/12: picked up by Nick Ward.)');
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
