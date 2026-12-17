// The Jira write card's follow-up box, in the window (static markup: nothing here clicks). A note or comment, the
// finding's included, has a box and Ask Claude; a write that only sets a field has neither. Ask Claude sends the box's
// current text; while Claude revises, nothing can be posted or skipped; a failure shows why and keeps the box.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { waitItems } from '../../src/app/board.js';
import { JiraWritePanel, reviseAnswer } from '../../src/app/renderer/JiraWritePanel.js';
import { WaitPanel } from '../../src/app/renderer/WaitPanel.js';
import { type JiraWrite, type Job, createJob } from '../../src/core/job.js';

const AT = '2026-12-15T10:00:00.000Z';
const job = (writes: JiraWrite[]): Job => ({ ...createJob({ id: 'job-7', request: 'Read ND-7', kind: 'ticket', ticketKey: 'ND-7', repoPath: 'C:/r/x', baseBranch: 'main' }, AT), jiraWrites: writes });
const write = (over: Partial<JiraWrite> = {}): JiraWrite => ({
  id: 'finding-1',
  ticket: 'ND-7',
  kind: 'comment',
  value: 'There are 42 members on the old plan.',
  comment: null,
  title: 'Post as comment on ND-7',
  state: 'proposed',
  result: null,
  ...over,
});
const panel = (w: JiraWrite): string => renderToStaticMarkup(createElement(JiraWritePanel, { job: job([w]), write: w }));
const button = (html: string, label: string): string => new RegExp(`<button[^>]*>${label}</button>`).exec(html)?.[0] ?? '';

describe('the follow-up box (check 1)', () => {
  it.each([
    ['a comment', write()],
    ['an internal note', write({ kind: 'internal-note', ticket: 'NT-9', title: 'Internal note on NT-9' })],
  ])('%s has a Follow-up for Claude box and Ask Claude, which is off while the box is empty', (_name, w) => {
    const html = panel(w);
    expect(html).toContain('Follow-up for Claude');
    expect(html).toContain('class="follow-up-text"');
    expect(button(html, 'Ask Claude')).toContain('disabled=""');
  });

  it('is on the card Waiting on you draws for the finding\'s comment, not only on the bare panel', () => {
    const w = write();
    const item = waitItems(job([w])).find((i) => i.kind === 'jira-write');
    expect(item).toBeDefined();
    const html = renderToStaticMarkup(createElement(WaitPanel, { job: job([w]), item: item!, repos: [] }));
    expect(html).toContain('Follow-up for Claude');
    expect(html).toContain('>Ask Claude</button>');
  });

  it.each(['labs', 'transition', 'assign', 'read'] as const)('a %s write has neither', (kind) => {
    const html = panel(write({ kind, value: 'x', comment: kind === 'transition' ? 'moved' : null }));
    expect(html).not.toContain('Follow-up for Claude');
    expect(html).not.toContain('Ask Claude');
  });

  it('leaves Post and Skip as they were when nothing is revising', () => {
    const html = panel(write());
    expect(button(html, 'Post as comment on ND-7')).not.toContain('disabled');
    expect(button(html, 'Skip')).not.toContain('disabled');
    expect(html).not.toContain('Claude is revising');
  });
});

describe('Ask Claude sends the box as it is (check 2)', () => {
  it('carries the edited text and the instruction, not the write\'s own value', () => {
    const w = write();
    expect(reviseAnswer(w, 'EDITED', 'shorter')).toEqual({ type: 'JiraWriteRevise', id: 'finding-1', text: 'EDITED', instruction: 'shorter' });
    expect(reviseAnswer(w, 'EDITED', 'shorter').text).not.toBe(w.value);
  });

  it('while revising, Post, Skip and Ask Claude are off, the text is locked and the card says so', () => {
    const html = panel(write({ revising: true }));
    expect(html).toContain('Claude is revising the draft…');
    for (const label of ['Post as comment on ND-7', 'Skip', 'Ask Claude']) expect(button(html, label)).toContain('disabled=""');
    expect(html).toMatch(/<textarea[^>]*readOnly=""[^>]*>There are 42/);
  });
});

describe('a failed revision (check 10)', () => {
  const html = panel(write({ reviseError: 'claude stopped without an answer' }));

  it('shows why, keeps the draft in the box and leaves Post and Skip on', () => {
    expect(html).toContain('<p class="error follow-up-error">claude stopped without an answer</p>');
    expect(html).toContain('There are 42 members on the old plan.');
    expect(button(html, 'Post as comment on ND-7')).not.toContain('disabled');
    expect(html).not.toContain('Claude is revising');
  });

  it('keeps the follow-up box there to try again (Ask Claude is only off while its text is empty)', () => {
    expect(html).toContain('class="follow-up-text"');
    expect(button(html, 'Ask Claude')).toContain('disabled=""');
    expect(html).not.toMatch(/<textarea[^>]*readOnly/);
  });
});

describe('earlier drafts (check 9)', () => {
  it('lists each earlier text, newest first, and none when there are none', () => {
    const html = panel(write({ drafts: ['FIRST draft', 'SECOND draft'] }));
    expect(html).toContain('Earlier drafts (2)');
    expect(html.indexOf('SECOND draft')).toBeLessThan(html.indexOf('FIRST draft'));
    expect(panel(write())).not.toContain('Earlier drafts');
  });
});
