// From Jira's pure side: keys, the JQL each way of finding runs, a row from twg's JSON (with its parent and links),
// ADF flattened, and the planned job a ticked item starts as (done-when checks 4 and 5).

import { describe, expect, it } from 'vitest';
import { FEEDBACK_SEARCH, moscowFromPriority } from '../../src/core/project.js';
import {
  adfText,
  keysJql,
  linksLine,
  parentLine,
  parseDrafts,
  parseKeys,
  plannedDraftOf,
  queryJql,
  workItemFullOf,
  workItemRowOf,
} from '../../src/core/workitem.js';

/** One issue as `twg jira workitem query` gives it (fields flattened; a link's other item under its own `fields`). */
const RAW_ROW = {
  id: '1',
  key: 'ND-701',
  summary: 'Feedback: the export button does nothing',
  status: { name: 'To Do' },
  priority: { name: 'Major' },
  parent: { id: '9', key: 'ND-600', fields: { summary: 'Export rework', issuetype: { name: 'Epic' } } },
  issuelinks: [
    {
      type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
      outwardIssue: { key: 'ND-610', fields: { summary: 'Export API', status: { name: 'In Progress' } } },
    },
    {
      type: { name: 'Cloners', inward: 'is cloned by', outward: 'clones' },
      inwardIssue: { key: 'NT-1234', fields: { summary: 'Customer report', status: { name: 'Open' } } },
    },
  ],
};

describe('finding work items', () => {
  it('reads pasted keys (commas or spaces, any case), once each', () => {
    expect(parseKeys('nd-1, ND-2  ND-1\nNT-30')).toEqual(['ND-1', 'ND-2', 'NT-30']);
    expect(keysJql(['ND-1', 'ND-2'])).toBe('key in (ND-1, ND-2)');
  });

  it("refuses a word that isn't a key, naming it", () => {
    expect(parseKeys('ND-1 foo')).toBe("'foo' isn't a work item key, like ND-123");
    expect(queryJql({ keys: 'ND-1; drop' })).toEqual({ refused: "'drop' isn't a work item key, like ND-123" });
    expect(queryJql({ keys: '  ' })).toEqual({ refused: expect.stringMatching(/Paste one or more/) });
  });

  it('runs keys as key in (…), the saved search as Feedback for me, and a typed JQL as written', () => {
    expect(queryJql({ keys: 'ND-1 ND-2' })).toBe('key in (ND-1, ND-2)');
    expect(queryJql({ feedback: true })).toBe(FEEDBACK_SEARCH.jql);
    expect(queryJql({ jql: ' project = ND AND labels = x ' })).toBe('project = ND AND labels = x');
  });

  it('Feedback for me is open, labelled ariadne-feedback and assigned to Nick', () => {
    expect(FEEDBACK_SEARCH.name).toBe('Feedback for me');
    expect(FEEDBACK_SEARCH.jql).toContain('labels = "ariadne-feedback"');
    expect(FEEDBACK_SEARCH.jql).toContain('assignee = currentUser()');
    expect(FEEDBACK_SEARCH.jql).toContain('statusCategory != Done');
  });

  it('gives a row its key, summary, status, priority, parent and linked items', () => {
    const row = workItemRowOf(RAW_ROW);
    expect(row).toEqual({
      key: 'ND-701',
      summary: 'Feedback: the export button does nothing',
      status: 'To Do',
      priority: 'Major',
      parent: { key: 'ND-600', summary: 'Export rework', type: 'Epic' },
      links: [
        { type: 'blocks', key: 'ND-610', summary: 'Export API', status: 'In Progress' },
        { type: 'is cloned by', key: 'NT-1234', summary: 'Customer report', status: 'Open' },
      ],
    });
    expect(parentLine(row)).toBe('Part of ND-600 · Export rework (Epic)');
    expect(linksLine(row)).toBe('Linked: blocks ND-610 (In Progress), is cloned by NT-1234 (Open)');
  });

  it('reads a row with no parent, no links and the "Unset" priority as none', () => {
    const row = workItemRowOf({ key: 'ND-9', summary: 'x', status: { name: 'Done' }, priority: { name: 'Unset' } });
    expect(row).toMatchObject({ priority: null, parent: null, links: [] });
    expect(parentLine(row)).toBeNull();
    expect(linksLine(row)).toBeNull();
  });
});

describe('a ticked item becomes a planned job (check 5)', () => {
  const adf = {
    type: 'doc',
    version: 1,
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Clicking Export on the report page' }, { type: 'hardBreak' }, { type: 'text', text: 'does nothing.' }] },
      { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Chrome' }] }] }] },
    ],
  };

  it('flattens ADF to plain text, and keeps a string as it is', () => {
    expect(adfText(adf)).toBe('Clicking Export on the report page\ndoes nothing.\n- Chrome');
    expect(adfText('  plain  ')).toBe('plain');
    expect(adfText(null)).toBe('');
  });

  it('takes request = summary then description, done when = acceptance criteria, band from priority, and its ticket', () => {
    const full = workItemFullOf(
      { key: 'ND-701', summary: 'Export does nothing', priority: { name: 'Critical' }, description: adf, customfield_10600: 'Export downloads a CSV' },
      'customfield_10600',
    );
    expect(plannedDraftOf(full, 'nuero', ['D2'])).toEqual({
      request: 'Export does nothing\n\nClicking Export on the report page\ndoes nothing.\n- Chrome',
      repo: 'nuero',
      doneWhen: 'Export downloads a CSV',
      moscow: 'must',
      dependsOn: ['D2'],
      ticket: 'ND-701',
    });
  });

  it('leaves done when empty for Nick with no acceptance criteria, and the request the summary alone with no description', () => {
    const full = workItemFullOf({ key: 'ND-8', summary: 'Tidy logs', priority: null }, 'customfield_10600');
    expect(full.acceptance).toBeNull();
    expect(plannedDraftOf(full)).toMatchObject({ request: 'Tidy logs', doneWhen: '', moscow: 'should', ticket: 'ND-8' });
  });

  it('starts Blocker and Critical as Must, Minor as Could, the rest and none as Should', () => {
    expect(moscowFromPriority('Blocker')).toBe('must');
    expect(moscowFromPriority('Critical')).toBe('must');
    expect(moscowFromPriority('Major')).toBe('should');
    expect(moscowFromPriority('Normal')).toBe('should');
    expect(moscowFromPriority(null)).toBe('should');
    expect(moscowFromPriority('Minor')).toBe('could');
  });

  it('checks what the window sends: a draft with a bad rating or a non-list is refused', () => {
    const ok = { request: 'r', repo: 'r1', doneWhen: 'd', moscow: 'could', dependsOn: ['A'], ticket: 'ND-1' };
    expect(parseDrafts([ok])).toEqual([ok]);
    expect(parseDrafts([{ ...ok, moscow: 'maybe' }])).toBeNull();
    expect(parseDrafts({ ...ok })).toBeNull();
    expect(parseDrafts([{ ...ok, dependsOn: [1] }])).toBeNull();
  });
});

describe('a draft that is a further part', () => {
  const ok = { request: 'r', repo: 'r1', doneWhen: 'd', moscow: 'could', dependsOn: [], ticket: 'ND-1' };

  it('keeps part only when it is true, drops false, and refuses any other type', () => {
    expect(parseDrafts([{ ...ok, part: true }])).toEqual([{ ...ok, part: true }]);
    expect(parseDrafts([ok])).toEqual([ok]);
    expect(parseDrafts([{ ...ok, part: false }])).toEqual([ok]);
    expect(parseDrafts([{ ...ok, part: 'yes' }])).toBeNull();
    expect(parseDrafts([{ ...ok, part: 1 }])).toBeNull();
  });
});
