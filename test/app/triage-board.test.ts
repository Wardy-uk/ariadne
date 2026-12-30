import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TRIAGE, boardOf, hardViewOf, nowLine, outcomeLine, triageViewOf, waitItems, waitLabel } from '../../src/app/board.js';
import { repoOptions } from '../../src/app/box.js';
import { TriagePanel } from '../../src/app/renderer/TriagePanel.js';
import { TriageRepo } from '../../src/app/renderer/TriageRepo.js';
import { reportOf } from '../../src/app/report.js';
import { TRIAGE_NEEDS_KEY, triageFromBox } from '../../src/app/request.js';
import { control } from '../../src/control.js';
import { type Job, createJob } from '../../src/core/job.js';
import { type JobEvent, type StepCheck, transition } from '../../src/core/machine.js';
import { DRAFT_NOTE, parseVerdict } from '../../src/core/triage.js';
import type { Runner } from '../../src/runner/runner.js';
import { Store } from '../../src/store/store.js';

const T0 = '2026-12-29T09:00:00.000Z';
const T1 = '2026-12-29T09:05:00.000Z';
const id = (key: string | null) => `${(key ?? 'job').toLowerCase()}-abc`;

describe('the box: Triage this ticket (check 1)', () => {
  it.each([
    ['nd-123', 'ND-123'],
    [' NT-45 ', 'NT-45'],
    ['ND-7', 'ND-7'],
  ])('%j makes a triage job on %s with no repo', (text, key) => {
    const job = triageFromBox(text, { id });
    expect(job).toMatchObject({ kind: 'triage', ticketKey: key, repoPath: '', baseBranch: '', request: `Triage ${key}`, title: null });
    expect(typeof job === 'object' && job.id).toBe(id(key));
  });

  it.each([[''], ['   '], ['fix it'], ['ND-1 and ND-2'], ['ND-1 fix it'], ['please triage ND-1'], ['ABC-1'], ['ND-'], ['ND-1,ND-2'], ['ND-12a']])('%j makes no job and says one ND or NT key is needed', (text) => {
    expect(triageFromBox(text, { id })).toBe(TRIAGE_NEEDS_KEY);
    expect(TRIAGE_NEEDS_KEY).toContain('one ticket key, ND or NT');
  });

  it('the Repo list offers it, with a value that is never a repo path', () => {
    const option = repoOptions([]).find((o) => o.value === TRIAGE);
    expect(option?.label).toBe('Triage this ticket (ND or NT key)');
    expect(TRIAGE).not.toContain('/');
  });
});

const EVIDENCE = '\n## Evidence\n\n- ND-123: the customer lists the missing row\n- src/export.ts:42: the loop stops one short\n';
const supportFix = `Verdict: support fix\nConfidence: low\nCheap check: none\nNext step: Run the steps, then send the reply.\nSummary: A re-run fixes it.\n${EVIDENCE}\n## Steps\n\n1. Open the admin screen.\n2. Re-run the import.\n\n## Check it worked\n\nThe row is back.\n\n## Draft reply\n\nHello, we re-ran it.\n`;
const needInfo = `Verdict: need information\nConfidence: high\nCheap check: waiting on someone\nNext step: Send the question.\nSummary: The branch is unknown.\n${EVIDENCE}\n## Question\n\nWhich branch is affected?\n\nAsk: the customer\n`;

function triaged(md: string): Job {
  let job = createJob({ id: 'job-1', request: 'Triage ND-123', kind: 'triage', ticketKey: 'ND-123', repoPath: '', baseBranch: '' }, T0);
  const events: JobEvent[] = [
    { type: 'SlotGranted' },
    { type: 'SessionStarted', step: 'understand', sessionId: 'A' } as JobEvent,
    { type: 'StepEnded', step: 'understand', outcome: { kind: 'finished', check: { verdict: parseVerdict(md) } satisfies StepCheck } } as JobEvent,
  ];
  for (const e of events) {
    const t = transition(job, e, T1);
    expect(t.rejected).toBeNull();
    job = t.job;
  }
  return job;
}

describe('the card and the job screen (check 8)', () => {
  it('the card says what it settled: Triage: <verdict> (<confidence> confidence): <next step>', () => {
    const job = triaged(supportFix);
    expect(nowLine(job)).toBe('Triage: support fix (low confidence): Run the steps, then send the reply.');
    expect(outcomeLine(job)).toBe(nowLine(job));
    const card = boardOf([job], Date.parse(T1)).columns.flatMap((c) => c.cards).find((c) => c.id === 'job-1');
    expect(card?.repo).toBe('triage');
    expect(card?.now).toBe(nowLine(job));
  });

  it('a triage has no Hard switch', () => {
    expect(hardViewOf(triaged(supportFix))).toBeNull();
  });

  it('the support fix view: confidence, cheap check, evidence, next step, steps, the check and the draft reply (marked)', () => {
    const v = triageViewOf(triaged(supportFix));
    expect(v).toMatchObject({
      verdict: 'support-fix',
      heading: 'Support fix · low confidence',
      confidence: 'low',
      settledBy: 'No cheap check settled it',
      summary: 'A re-run fixes it.',
      evidence: ['ND-123: the customer lists the missing row', 'src/export.ts:42: the loop stops one short'],
      nextStep: 'Run the steps, then send the reply.',
      steps: ['Open the admin screen.', 'Re-run the import.'],
      check: 'The row is back.',
    });
    expect(v?.drafts).toEqual([{ heading: 'Draft reply', text: 'Hello, we re-ran it.', who: null, note: DRAFT_NOTE }]);
  });

  it('the need-information view: the question, who it is for, and the cheap check that settled it', () => {
    const v = triageViewOf(triaged(needInfo));
    expect(v?.settledBy).toBe('Settled by: waiting on someone');
    expect(v?.steps).toBeNull();
    expect(v?.drafts).toEqual([{ heading: 'Question', text: 'Which branch is affected?', who: 'the customer', note: DRAFT_NOTE }]);
  });

  it('is null for a job that did not end with a verdict', () => {
    expect(triageViewOf(createJob({ id: 'j', request: 'r', kind: 'build', repoPath: 'C:/r', baseBranch: 'main' }, T0))).toBeNull();
  });

  it('the panel shows the verdict, evidence, next step and each draft marked, with a Copy button, and sends nothing', () => {
    const html = renderToStaticMarkup(createElement(TriagePanel, { job: triaged(supportFix) }));
    for (const text of ['Verdict: Support fix · low confidence', 'No cheap check settled it', 'Evidence', 'src/export.ts:42', 'Next step', 'Run the steps, then send the reply.', 'Steps', 'Check it worked', 'Draft reply', 'Hello, we re-ran it.', DRAFT_NOTE, 'Copy draft reply']) {
      expect(html).toContain(text);
    }
    expect(renderToStaticMarkup(createElement(TriagePanel, { job: triaged(needInfo) }))).toContain('For: the customer');
    expect(html).not.toMatch(/Send<|>Post<|Send it/);
    expect(renderToStaticMarkup(createElement(TriagePanel, { job: createJob({ id: 'j', request: 'r', kind: 'build', repoPath: 'C:/r', baseBranch: 'main' }, T0) }))).toBe('');
  });

  it('the phone report calls a verdict Triaged, and a triage with no title has a plain name', () => {
    const job = triaged(supportFix);
    const r = reportOf({ copy: { id: 'c', name: 'n' }, jobs: [job], runsOf: () => [], projects: [] });
    expect(r.jobs[0]).toMatchObject({ step: 'Triaged', title: 'ND-123' });
    const noKey = { ...job, ticketKey: null };
    expect(reportOf({ copy: { id: 'c', name: 'n' }, jobs: [noKey], runsOf: () => [], projects: [] }).jobs[0]?.title).toBe('Triage (no title yet)');
  });

});

describe('a code fix that asks which repo (24 Dec 2026)', () => {
  const codeFix = `Verdict: code fix\nConfidence: high\nCheap check: none\nNext step: Hand it to the dev team.\nSummary: The export drops the last row.\n${EVIDENCE}`;
  const asking = (): Job => {
    const t = transition(triaged(codeFix), { type: 'TriageRepoAsked', candidates: ['web', 'api'], why: 'ND-123 is about Export, and more than one repo serves it' }, T1);
    expect(t.rejected).toBeNull();
    return t.job;
  };
  const repos = [
    { name: 'web', path: 'C:/web' },
    { name: 'api', path: 'C:/api' },
    { name: 'docs', path: 'C:/docs' },
  ];

  it('is one wait item with its own label, never one per candidate', () => {
    const items = waitItems(asking());
    expect(items.filter((i) => i.kind === 'triage-repo')).toEqual([{ kind: 'triage-repo', candidates: ['web', 'api'], why: 'ND-123 is about Export, and more than one repo serves it' }]);
    expect(waitLabel({ kind: 'triage-repo', candidates: ['web', 'api'], why: 'x' })).toBe('Waiting on you: which repo for the code fix?');
    expect(boardOf([asking()], Date.parse(T1)).waitingOnYou).toBe(1);
  });

  it('the card asks, lists the candidates first then the other repos, and has Start there and Not now', () => {
    const html = renderToStaticMarkup(createElement(TriageRepo, { job: asking(), candidates: ['web', 'api'], why: 'ND-123 is about Export, and more than one repo serves it', repos }));
    expect(html).toContain('Which repo for the code fix?');
    expect(html).toContain('more than one repo serves it');
    expect(html).toContain('Start there');
    expect(html).toContain('Not now');
    expect(html.indexOf('>web<')).toBeLessThan(html.indexOf('>docs<'));
    expect(html.indexOf('>api<')).toBeLessThan(html.indexOf('>docs<'));
  });

  it('the verdict panel says where a code fix was carried on, and only then', () => {
    const handed = transition(asking(), { type: 'TriageHandedOn', jobId: 'nd-123-abc', repoName: 'web' }, T1).job;
    expect(triageViewOf(handed)?.carriedOn).toBe('Carried on as nd-123-abc in web');
    expect(renderToStaticMarkup(createElement(TriagePanel, { job: handed }))).toContain('Carried on as nd-123-abc in web');
    expect(triageViewOf(asking())?.carriedOn).toBeNull();
    expect(renderToStaticMarkup(createElement(TriagePanel, { job: asking() }))).not.toContain('Carried on');
    expect(waitItems(handed).filter((i) => i.kind === 'triage-repo')).toEqual([]);
  });
});

describe('ctl jobs prints the verdict line (check 8)', () => {
  let dir: string;
  let store: Store;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'work-loop-triage-ctl-'));
    store = new Store(join(dir, 'jobs.sqlite'));
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('shows the same outcome line', async () => {
    store.saveJob(triaged(supportFix));
    const run = control({} as unknown as Runner, store, () => {});
    expect(await run('jobs')).toContain('Triage: support fix (low confidence): Run the steps, then send the reply.');
  });
});

// The escalation draft on the job screen: seven fields, each a draft or a marked gap, nothing moved or written.
const escalateMd = (extra: string): string =>
  `Verdict: escalate\nConfidence: high\nCheap check: none\nNext step: Hand to Tier 3 (Development).\nSummary: Needs a developer.\n${EVIDENCE}\n${extra}`;
const FIELD_SECTIONS =
  '## TL;DR\n\nThe export drops a row.\n\n## Agent Summary\n\nStops one row short.\n\n## Escalation Reason\n\nNeeds a code change.\n\n## Troubleshooting Performed\n\n1. Re-ran it.\n\n## Issue Environment\n\nProduct X, account 42.\n\n## Expected Outcome\n\nEvery row appears.\n\n## Development Details\n\nSee src/export.ts:42.\n';
const LABELS = ['TL;DR', 'Agent Summary', 'Escalation Reason', 'Troubleshooting Performed', 'Issue Environment', 'Expected Outcome', 'Development Details'];
const IDS = ['customfield_13184', 'customfield_13185', 'customfield_13186', 'customfield_13212', 'customfield_13213', 'customfield_13214', 'customfield_13215'];

describe('the escalation draft (checks 4 to 7)', () => {
  it('has seven rows in the skill order, each with its label, Jira id and text, marked as a draft (check 4)', () => {
    const e = triageViewOf(triaged(escalateMd(FIELD_SECTIONS)))?.escalation;
    expect(e?.rows.map((r) => r.label)).toEqual(LABELS);
    expect(e?.rows.map((r) => r.fieldId)).toEqual(IDS);
    expect(e?.rows.map((r) => r.gap)).toEqual(Array(7).fill(false));
    expect(e?.rows[0]).toEqual({ label: 'TL;DR', fieldId: 'customfield_13184', text: 'The export drops a row.', gap: false, note: DRAFT_NOTE });
    expect(e?.rows.every((r) => r.note === DRAFT_NOTE)).toBe(true);
  });

  it('marks a gap with no text and gap: true, so it cannot be mistaken for a filled row (check 4)', () => {
    const e = triageViewOf(triaged(escalateMd('## TL;DR\n\n[one sentence]\n\n## Escalation Reason\n\nNeeds a code change.\n')))?.escalation;
    const rows = e?.rows ?? [];
    expect(rows).toHaveLength(7);
    expect(rows[0]).toMatchObject({ label: 'TL;DR', text: null, gap: true });
    expect(rows[2]).toMatchObject({ label: 'Escalation Reason', text: 'Needs a code change.', gap: false });
    expect(rows.filter((r) => r.gap)).toHaveLength(6);
  });

  it('is null for every other verdict, even with a TL;DR section in the file (check 4)', () => {
    expect(triageViewOf(triaged(supportFix))?.escalation).toBeNull();
    expect(triageViewOf(triaged(needInfo))?.escalation).toBeNull();
    expect(triageViewOf(triaged(`${supportFix}\n## TL;DR\n\nSneaky.\n`))?.escalation).toBeNull();
  });

  it('reads an escalate saved before the draft existed as seven gaps', () => {
    const job = triaged(escalateMd(FIELD_SECTIONS));
    if (job.outcome?.kind !== 'verdict') throw new Error('expected a verdict');
    const { escalation: _gone, ...old } = job.outcome.verdict;
    const e = triageViewOf({ ...job, outcome: { ...job.outcome, verdict: old } })?.escalation;
    expect(e?.rows.map((r) => r.gap)).toEqual(Array(7).fill(true));
  });

  it("lists SOP-007's four conditions and always leaves the colleague's agreement to confirm (check 5)", () => {
    const e = triageViewOf(triaged(escalateMd(FIELD_SECTIONS)))?.escalation;
    expect(e?.conditions.map((c) => c.text)).toEqual(['Full diagnosis', 'Reproduction steps', 'A Tier 2 colleague has agreed', 'Resolution attempted at Tier 2 and hit a limit']);
    expect(e?.conditions.map((c) => c.state)).toEqual(['drafted', 'drafted', 'confirm', 'drafted']);
    const claim = FIELD_SECTIONS.replace('Needs a code change.', 'Colleague agreed: yes. A Tier 2 colleague has agreed.');
    const claimed = triageViewOf(triaged(escalateMd(`${claim}\nColleague agreed: yes\n`)))?.escalation;
    expect(claimed?.conditions.find((c) => c.text === 'A Tier 2 colleague has agreed')?.state).toBe('confirm');
    // No field at all: the three drafted conditions fall back to confirm too.
    const none = triageViewOf(triaged(escalateMd('')))?.escalation;
    expect(none?.conditions.map((c) => c.state)).toEqual(['confirm', 'confirm', 'confirm', 'confirm']);
  });

  it('draws one Copy button per field, a disabled one on a gap, the tier line, and no control that moves or writes (check 6)', () => {
    const html = renderToStaticMarkup(createElement(TriagePanel, { job: triaged(escalateMd('## TL;DR\n\nThe export drops a row.\n')) }));
    expect(html).toContain('Escalation draft');
    expect(html).toContain('ARIADNE only drafts: moving the ticket or changing its tier is yours, after a Tier 2 colleague has agreed.');
    expect(html).toContain('confirm with a colleague first');
    for (const id of IDS) expect(html).toContain(id);
    const block = html.slice(html.indexOf('aria-label="Escalation draft"'));
    const buttons = block.match(/<button[^>]*>/g) ?? [];
    expect(buttons).toHaveLength(7);
    for (const label of LABELS) expect(block).toContain(`Copy ${label}`);
    expect(buttons.filter((b) => b.includes('disabled'))).toHaveLength(6);
    expect(block).toContain('Gap: fill this in');
    expect(block).not.toMatch(/Escalate now|Transition|Set tier|Change tier|Write to Jira|Move the ticket/i);
  });

  it('draws no escalation block for other verdicts (check 6)', () => {
    const html = renderToStaticMarkup(createElement(TriagePanel, { job: triaged(supportFix) }));
    expect(html).not.toContain('Escalation draft');
    expect(html).not.toContain('customfield_');
  });

  it('never transitions, sets a tier or writes a field: the panel has no such call (check 7)', () => {
    const panel = readFileSync(new URL('../../src/app/renderer/TriagePanel.tsx', import.meta.url), 'utf8');
    expect(panel).not.toMatch(/twg|transition|writeJira|dispatch|customfield_|fetch\(|\.answer\(|window\.workLoop/i);
  });
});
