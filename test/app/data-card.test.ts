// The data card in the window: the database, why, the SQL with Copy and a paste box, "I ran this" off while the box is
// empty; a fix drawn and worded differently from a read; and "I ran this" recorded under the app's account, not the window's.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { windowActions } from '../../src/app/actions.js';
import { ANSWERS } from '../../src/app/api.js';
import { waitItems, waitLabel } from '../../src/app/board.js';
import { WaitPanel } from '../../src/app/renderer/WaitPanel.js';
import { type DataRequestWait, type Job, createJob, waitsOnYou } from '../../src/core/job.js';
import type { JobEvent } from '../../src/core/machine.js';

const AT = '2026-12-14T10:00:00.000Z';
const job = (over: Partial<Job> = {}): Job => ({ ...createJob({ id: 'job-7', request: 'Count the old members', kind: 'ticket', ticketKey: 'ND-9', repoPath: 'C:/r/x', baseBranch: 'main' }, AT), ...over });
const SQL = "SELECT COUNT(*) FROM dbo.Members WHERE Status = 'Old' AND Name <> '<b>'";
const read: DataRequestWait = { kind: 'data-request', request: 'read', database: 'Techservices', why: 'count the old members', sql: SQL };
const fix: DataRequestWait = { kind: 'data-request', request: 'fix', database: 'Techservices', why: 'archive them', sql: '-- expected: 2\nSELECT 1' };
const panel = (wait: DataRequestWait): string => renderToStaticMarkup(createElement(WaitPanel, { job: job({ waiting: wait }), item: wait, repos: [] }));

describe('the read card (check 1)', () => {
  const html = panel(read);

  it('shows the database, the why, the SQL with Copy, a paste box and I ran this', () => {
    expect(html).toContain('Run this read query');
    expect(html).toContain('Techservices');
    expect(html).toContain('count the old members');
    expect(html).toContain('<pre class="data-sql">SELECT COUNT(*) FROM dbo.Members WHERE Status = &#x27;Old&#x27; AND Name &lt;&gt; &#x27;&lt;b&gt;&#x27;</pre>');
    expect(html).toContain('>Copy</button>');
    expect(html).toContain('<textarea');
    expect(html).toContain('>I ran this</button>');
  });

  it('keeps I ran this off while the paste box is empty', () => {
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>I ran this<\/button>/);
  });

  it('is on the board as a wait that counts, with its own label', () => {
    const j = job({ waiting: read });
    expect(waitsOnYou(j)).toBe(true);
    expect(waitLabel(waitItems(j)[0]!)).toBe('Waiting on you: Run this read query on Techservices');
  });

  it('shows why a paste was refused, under the box', () => {
    const refused = panel({ ...read, refused: 'the paste holds a connection string: nothing was kept' });
    expect(refused).toContain('<p class="error">the paste holds a connection string: nothing was kept</p>');
    expect(html).not.toContain('class="error"');
  });
});

describe('the fix card is labelled and coloured differently (check 4)', () => {
  it('says FIX, is red (data-fix) and says it rolls back unless @@ROWCOUNT matches', () => {
    const html = panel(fix);
    expect(html).toContain('Run this FIX: it changes live data');
    expect(html).toContain('class="wait data-card data-fix"');
    expect(html).toContain('rolls back unless @@ROWCOUNT matches');
    expect(html).toContain('Waiting on you: Run this FIX on Techservices');
    expect(html).toContain('>I ran this</button>');
  });

  it('a read carries neither the word FIX nor the fix class', () => {
    const html = panel(read);
    expect(html).not.toContain('FIX');
    expect(html).not.toContain('data-fix');
    expect(html).toContain('class="wait data-card data-read"');
  });
});

describe('"I ran this" through the window\'s actions (check 8)', () => {
  const sent: { id: string; event: JobEvent }[] = [];
  const actions = (who?: () => string) =>
    windowActions({
      runner: { dispatch: (id: string, event: JobEvent) => (sent.push({ id, event }), null), answerApproval: () => null, markMerged: () => null, mergeNow: () => null, mergeWhenReady: () => null } as never,
      projects: { setKeepGoing: () => null, start: async () => null, add: () => null, views: () => ({ projects: [], errors: [] }) },
      ...(who ? { who } : {}),
    });

  it('is an answer the window may send', () => {
    expect(ANSWERS).toContain('DataRan');
  });

  it('records the confirmed account, whatever the window says', () => {
    sent.length = 0;
    actions(() => 'Nick Ward').answer('job-7', { type: 'DataRan', result: 'Count\n2', by: 'Someone Else' });
    expect(sent).toEqual([{ id: 'job-7', event: { type: 'DataRan', result: 'Count\n2', by: 'Nick Ward' } }]);
  });

  it('says "you" when no account is confirmed, and takes no non-text result', () => {
    sent.length = 0;
    actions().answer('job-7', { type: 'DataRan', result: 'x', by: 'Not Me' });
    actions().answer('job-7', { type: 'DataRan', result: 42, by: 'Not Me' });
    expect(sent.map((s) => s.event)).toEqual([
      { type: 'DataRan', result: 'x', by: 'you' },
      { type: 'DataRan', result: '', by: 'you' },
    ]);
  });
});
