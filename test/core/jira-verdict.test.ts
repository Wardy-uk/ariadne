// The `verdict` moment: a triage never claims its ticket, and its one write is the verdict as an ND comment or an NT internal note.
import { describe, expect, it } from 'vitest';
import { type JiraFacts, draftWrites } from '../../src/core/jira.js';
import { hasGap } from '../../src/core/job.js';

const me = { accountId: 'acc-nick', name: 'Nick Ward' };
const TEXT = 'Triage: code fix (high confidence): Hand it to the dev team.\n\nSummary: The export drops the last row.';
const nd = (over: Partial<NonNullable<JiraFacts['nd']>> = {}): JiraFacts => ({ me, nd: { key: 'ND-7', status: 'To Do', assigneeId: null, ...over }, nts: ['NT-9', 'NT-10'] });
const nt: JiraFacts = { me, nd: null, nts: ['NT-45'] };

describe('draftWrites for a triage verdict', () => {
  it('an ND ticket with linked NTs gets exactly one comment on the ND, whatever its status or assignee', () => {
    for (const over of [{}, { status: 'In Progress', assigneeId: 'acc-nick' }, { status: 'Done', assigneeId: 'someone-else' }, { status: 'To Peer Review' }]) {
      const ws = draftWrites('verdict', nd(over), null, '29/12', TEXT);
      expect(ws).toEqual([{ id: 'verdict-1', ticket: 'ND-7', kind: 'comment', value: TEXT, comment: null, title: 'Post as comment on ND-7' }]);
    }
  });

  it('an NT ticket gets exactly one internal note on it: no labs, comment, assign or transition', () => {
    const ws = draftWrites('verdict', nt, null, '29/12', TEXT);
    expect(ws).toEqual([{ id: 'verdict-1', ticket: 'NT-45', kind: 'internal-note', value: TEXT, comment: null, title: 'Internal note on NT-45' }]);
  });

  it('never proposes a claim kind of write, whatever the facts', () => {
    for (const facts of [nd(), nt, nd({ status: 'In Progress', assigneeId: 'acc-nick' })]) {
      const kinds = draftWrites('verdict', facts, 'https://x/pr/1', '29/12', TEXT).map((w) => w.kind);
      for (const k of ['assign', 'transition', 'labs']) expect(kinds).not.toContain(k);
    }
  });

  it('blank or null text gives nothing', () => {
    for (const text of [null, '', '  \n ']) {
      expect(draftWrites('verdict', nd(), null, '29/12', text)).toEqual([]);
      expect(draftWrites('verdict', nt, null, '29/12', text)).toEqual([]);
    }
  });

  it('ignores parts and prLinks, and the text is trimmed', () => {
    const ws = draftWrites('verdict', nd(), null, '29/12', `  ${TEXT}\n`, { claim: false, resolve: false }, ['https://x/pr/1']);
    expect(ws).toHaveLength(1);
    expect(ws[0]?.value).toBe(TEXT);
  });

  it('a card made from a bracket-free verdict has no gap, so it can be approved', () => {
    for (const w of draftWrites('verdict', nd(), null, '29/12', TEXT)) expect(hasGap(w.value)).toBe(false);
  });
});

describe('an ordinary ticket job drafts what it did before', () => {
  it('claim still assigns, moves and notes the linked NTs, and finding is unchanged', () => {
    const claim = draftWrites('claim', nd(), null, '29/12');
    expect(claim.map((w) => w.kind)).toEqual(['assign', 'transition', 'internal-note', 'labs', 'internal-note', 'labs']);
    const finding = draftWrites('finding', nd(), null, '29/12', TEXT);
    expect(finding.map((w) => `${w.kind} ${w.ticket}`)).toEqual(['comment ND-7', 'internal-note NT-9', 'labs NT-9', 'internal-note NT-10', 'labs NT-10']);
  });
});
