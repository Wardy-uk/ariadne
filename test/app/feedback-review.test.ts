// The window's Review friction notes (18 Dec 2026, check 14): the button, the list of exact texts with Send and Discard,
// Send all, and a host with no review calls showing none of it.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { WorkLoopApi } from '../../src/app/api.js';
import { ApiProvider } from '../../src/app/renderer/apiContext.js';
import { FeedbackReview, FeedbackReviewButton, approveAll, reviewCall } from '../../src/app/renderer/Feedback.js';
import type { ReviewItem } from '../../src/core/feedback.js';

const notes: ReviewItem[] = [
  { id: 4, jobId: 'job-a', jobTitle: 'Fix the thing', summary: '[Friction] a card', description: 'Friction noted by the job\'s steps:\nbuild: a card kept coming back for <npm run build>' },
  { id: 7, jobId: 'job-b', jobTitle: null, summary: '[Friction] another', description: 'review: the brief was unclear' },
];

/** A fake host with the review calls, recording each in order. */
function fakeApi(log: string[] = []): WorkLoopApi {
  return {
    feedbackReview: async () => notes,
    feedbackApprove: async (id: number) => {
      log.push(`approve ${id}`);
      return { ok: true, text: `Sent as ND-${id}` };
    },
    feedbackDiscard: async (id: number) => {
      log.push(`discard ${id}`);
      return { ok: true, text: 'Discarded' };
    },
  } as unknown as WorkLoopApi;
}

const draw = (api: WorkLoopApi, el: ReturnType<typeof createElement>): string => renderToStaticMarkup(createElement(ApiProvider, { api }, el));

describe('the Review friction notes button', () => {
  it('shows with the count when notes wait and the host has the review calls', () => {
    const html = draw(fakeApi(), createElement(FeedbackReviewButton, { count: 15 }));
    expect(html).toContain('Review friction notes (15)');
  });

  it('is not shown with no notes to review, or with no count at all', () => {
    expect(draw(fakeApi(), createElement(FeedbackReviewButton, { count: 0 }))).toBe('');
    expect(draw(fakeApi(), createElement(FeedbackReviewButton, { count: undefined }))).toBe('');
  });

  it('a host with no review calls shows none of it', () => {
    expect(draw({} as WorkLoopApi, createElement(FeedbackReviewButton, { count: 3 }))).toBe('');
    expect(draw({ feedbackReview: async () => notes } as unknown as WorkLoopApi, createElement(FeedbackReviewButton, { count: 3 }))).toBe('');
  });
});

describe('the review panel', () => {
  it("lists each note's job title and its exact text, with Send and Discard on each and Send all", () => {
    const html = draw(fakeApi(), createElement(FeedbackReview, { close: () => {}, initial: notes }));
    expect(html).toContain('Fix the thing');
    expect(html).toContain('job-b');
    expect(html).toContain('build: a card kept coming back for &lt;npm run build&gt;');
    expect(html).toContain('review: the brief was unclear');
    expect((html.match(/>Send<\/button>/g) ?? []).length).toBe(2);
    expect((html.match(/>Discard<\/button>/g) ?? []).length).toBe(2);
    expect(html).toContain('Send all (2)');
    expect(html).toContain('>Close</button>');
    expect(html).toContain('<pre>');
  });

  it('says so when there is nothing to review', () => {
    expect(draw(fakeApi(), createElement(FeedbackReview, { close: () => {}, initial: [] }))).toContain('No friction notes to review.');
  });
});

describe('Send, Discard and Send all call the host with the note id', () => {
  it('Send and Discard each call their one method with that id and return its line', async () => {
    const log: string[] = [];
    const api = fakeApi(log);
    expect(await reviewCall(api, 4, 'feedbackApprove')).toEqual({ ok: true, text: 'Sent as ND-4' });
    expect(await reviewCall(api, 7, 'feedbackDiscard')).toEqual({ ok: true, text: 'Discarded' });
    expect(log).toEqual(['approve 4', 'discard 7']);
  });

  it('Send all approves every listed note, one after another, and records each', async () => {
    const log: string[] = [];
    const order: string[] = [];
    const api = {
      ...fakeApi(log),
      // The first is slow: the second must still wait for it.
      feedbackApprove: async (id: number) => {
        order.push(`start ${id}`);
        await new Promise((r) => setTimeout(r, id === 4 ? 20 : 0));
        order.push(`end ${id}`);
        return { ok: true, text: `Sent as ND-${id}` };
      },
    } as unknown as WorkLoopApi;
    const recorded: [number, string][] = [];
    await approveAll(api, notes.map((n) => n.id), (id, say) => recorded.push([id, say.text]));
    expect(order).toEqual(['start 4', 'end 4', 'start 7', 'end 7']);
    expect(recorded).toEqual([[4, 'Sent as ND-4'], [7, 'Sent as ND-7']]);
  });

  it('a call that throws is that note\'s line, and Send all goes on to the next', async () => {
    const api = {
      feedbackApprove: async (id: number) => {
        if (id === 4) throw new Error('twg went away');
        return { ok: true, text: 'Sent as ND-7' };
      },
    } as unknown as WorkLoopApi;
    const recorded: [number, boolean, string][] = [];
    await approveAll(api, [4, 7], (id, say) => recorded.push([id, say.ok, say.text]));
    expect(recorded).toEqual([[4, false, 'twg went away'], [7, true, 'Sent as ND-7']]);
  });
});
