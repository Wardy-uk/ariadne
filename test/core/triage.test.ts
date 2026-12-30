import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CHEAP_CHECKS, DRAFT_NOTE, ESCALATION_FIELDS, VERDICTS, type EscalationDraft, type TriageVerdict, emptyEscalation, escalationGaps, parseVerdict, verdictLabel, verdictLead, verdictComment, verdictLine } from '../../src/core/triage.js';

const head = (verdict: string, extra = ''): string =>
  `Verdict: ${verdict}\nConfidence: high\nCheap check: none\nNext step: Ask the dev team to fix the export.\nSummary: The export drops the last row.\n${extra}`;
const evidence = '\n## Evidence\n\n- ND-123 comments: the customer lists the missing row\n- src/export.ts:42: the loop stops one short\n';
const supportFix = (verdict = 'support fix'): string =>
  `${head(verdict)}${evidence}\n## Steps\n\n1. Open the admin screen.\n2. Re-run the import.\n\n## Check it worked\n\nThe report shows the row again.\n\n## Draft reply\n\nHello, we re-ran the import. [Add the branch.]\n`;

function ok(md: string): TriageVerdict {
  const r = parseVerdict(md);
  if (!('ok' in r)) throw new Error(`expected ok, got ${r.error}`);
  return r.ok;
}
const error = (md: string): string => {
  const r = parseVerdict(md);
  if (!('error' in r)) throw new Error('expected an error');
  return r.error;
};

describe('parseVerdict: a full verdict (check 3)', () => {
  it('reads a code fix with its confidence, evidence and next step', () => {
    const v = ok(`${head('code fix')}${evidence}`);
    expect(v).toMatchObject({
      verdict: 'code-fix',
      confidence: 'high',
      cheapCheck: 'none',
      nextStep: 'Ask the dev team to fix the export.',
      summary: 'The export drops the last row.',
      evidence: ['ND-123 comments: the customer lists the missing row', 'src/export.ts:42: the loop stops one short'],
    });
    expect(v.steps).toBeUndefined();
    expect(v.draftReply).toBeUndefined();
    expect(verdictLine(v)).toBe('Triage: code fix (high confidence): Ask the dev team to fix the export.');
    expect(verdictLead(v)).toBe('triaged: code fix (high)');
  });

  it.each([
    ['close', 'close'],
    ['Close', 'close'],
    ['CODE FIX', 'code-fix'],
    ['code-fix', 'code-fix'],
    ['code_fix', 'code-fix'],
    ['**Escalate**', 'escalate'],
  ])('reads %s as %s', (written, stored) => {
    expect(ok(`${head(written)}${evidence}`).verdict).toBe(stored);
  });

  it('reads each of the six verdicts, in label, hyphen and underscore spelling and any case', () => {
    const complete = (verdict: string): string =>
      `${head(verdict)}${evidence}\n## Steps\n\n1. One.\n\n## Check it worked\n\nIt works.\n\n## Draft reply\n\nHello.\n\n## Question\n\nWhich branch?\n\nAsk: the customer\n`;
    for (const v of VERDICTS) {
      const label = verdictLabel(v);
      for (const spelling of [label, label.replace(' ', '-'), label.replace(' ', '_'), label.toUpperCase(), v]) {
        expect(ok(complete(spelling)).verdict, spelling).toBe(v);
      }
    }
  });

  it('reads the support fix: steps, the check and the draft reply', () => {
    const v = ok(supportFix());
    expect(v.verdict).toBe('support-fix');
    expect(v.steps).toEqual(['Open the admin screen.', 'Re-run the import.']);
    expect(v.check).toBe('The report shows the row again.');
    expect(v.draftReply).toBe('Hello, we re-ran the import. [Add the branch.]');
  });

  it('reads need information: the drafted question and who it is for', () => {
    const v = ok(`${head('need information')}${evidence}\n## Question\n\nWhich branch is affected?\n\nAsk: the customer\n`);
    expect(v.question).toBe('Which branch is affected?');
    expect(v.askWho).toBe('the customer');
    expect(v.draftReply).toBeUndefined();
  });

  it('takes the Ask line from inside the question section, and keeps it out of the question', () => {
    const v = ok(`${head('need information')}${evidence}\n## Question\n\nAsk: Priya in Lettings Ops\n\nCan you confirm the branch?\n`);
    expect(v.askWho).toBe('Priya in Lettings Ops');
    expect(v.question).toBe('Can you confirm the branch?');
  });

  it('reads a reply', () => {
    const v = ok(`${head('reply')}${evidence}\n## Draft reply\n\nThanks, it is fixed.\n`);
    expect(v.draftReply).toBe('Thanks, it is fixed.');
  });

  it('reads each cheap check, and a missing one as none', () => {
    const base = (line: string): string => `Verdict: close\nConfidence: low\n${line}Next step: Close it.\n${evidence}`;
    expect(ok(base('Cheap check: already fixed\n')).cheapCheck).toBe('already-fixed');
    expect(ok(base('Cheap check: Duplicate\n')).cheapCheck).toBe('duplicate');
    expect(ok(base('Cheap check: linked cluster\n')).cheapCheck).toBe('linked-cluster');
    expect(ok(base('Cheap check: waiting on someone\n')).cheapCheck).toBe('waiting');
    expect(ok(base('Cheap check: none\n')).cheapCheck).toBe('none');
    expect(ok(base('')).cheapCheck).toBe('none');
    expect(CHEAP_CHECKS).toHaveLength(5);
  });

  it('tolerates markdown around labels, a title, CRLF and a missing summary (which reads as the next step)', () => {
    const md = `# Triage of ND-1\r\n\r\n**Verdict:** close\r\n**Confidence:** Low\r\n- Next step: Close it\r\n\r\n## Evidence\r\n\r\n* ND-1 is resolved\r\n`;
    const v = ok(md);
    expect(v).toMatchObject({ verdict: 'close', confidence: 'low', nextStep: 'Close it', summary: 'Close it', evidence: ['ND-1 is resolved'] });
  });

  it('hides secrets in every text and cuts long ones', () => {
    const token = 'ghp_' + 'a'.repeat(36);
    const md = `${head('reply')}\n## Evidence\n\n- the ticket pastes ${token}\n\n## Draft reply\n\nUse ${token}. ${'x'.repeat(5000)}\n`;
    const v = ok(md);
    expect(JSON.stringify(v)).not.toContain(token);
    expect(v.evidence[0]).toContain('[hidden]');
    expect((v.draftReply ?? '').length).toBeLessThanOrEqual(4000);
  });

  it('does not read a Verdict or Ask line inside a code fence', () => {
    const md = `${head('need information')}${evidence}\n## Question\n\nWhich branch?\n\n\`\`\`\nAsk: nobody\n\`\`\`\n`;
    expect(error(md)).toMatch(/Ask:/);
  });
});

describe('parseVerdict: what stops the job, each with its reason (check 4)', () => {
  it('no Verdict line', () => {
    expect(error(`Confidence: high\nNext step: x\n${evidence}`)).toBe('verdict.md: no Verdict line (one of close, reply, support fix, code fix, escalate, need information)');
  });

  it.each([['maybe'], ['fix'], ['close or reply'], ['close, reply'], ['']])('a verdict outside the six: "%s"', (written) => {
    expect(error(`${head(written)}${evidence}`)).toMatch(/^verdict\.md: (no Verdict line|"[^"]*" is not a verdict \(close, reply, support fix, code fix, escalate, need information\))/);
  });

  it('names the word it could not read', () => {
    expect(error(`${head('maybe')}${evidence}`)).toBe('verdict.md: "maybe" is not a verdict (close, reply, support fix, code fix, escalate, need information)');
  });

  it('two Verdict lines', () => {
    expect(error(`Verdict: close\n${head('reply')}${evidence}`)).toBe('verdict.md: 2 Verdict lines: a triage ends with exactly one verdict');
  });

  it.each([['Confidence: medium\n'], ['Confidence: high or low\n'], ['']])('a confidence that is not high or low: %j', (line) => {
    const md = `Verdict: close\n${line}Next step: x\n${evidence}`;
    expect(error(md)).toMatch(/^verdict\.md: (no Confidence line|Confidence must be high or low)/);
  });

  it('an unknown cheap check', () => {
    expect(error(`Verdict: close\nConfidence: high\nCheap check: vibes\nNext step: x\n${evidence}`)).toMatch(/"vibes" is not a cheap check/);
  });

  it('no next step', () => {
    expect(error(`Verdict: close\nConfidence: high\n${evidence}`)).toBe('verdict.md: no Next step line (what a person does next)');
  });

  it('no evidence section, or an empty one', () => {
    expect(error('Verdict: close\nConfidence: high\nNext step: x\n')).toBe('verdict.md: no ## Evidence section');
    expect(error('Verdict: close\nConfidence: high\nNext step: x\n\n## Evidence\n\nnothing listed, only prose\n')).toMatch(/## Evidence has no items/);
  });

  it('a support fix missing steps, the check or the draft reply', () => {
    const md = supportFix();
    expect(error(md.replace(/## Steps[\s\S]*?(?=## Check)/, ''))).toMatch(/## Steps/);
    expect(error(md.replace(/## Check it worked[\s\S]*?(?=## Draft)/, ''))).toMatch(/## Check it worked/);
    expect(error(md.replace(/## Draft reply[\s\S]*$/, ''))).toMatch(/## Draft reply/);
    expect(error(md.replace('1. Open the admin screen.\n2. Re-run the import.', 'just do it'))).toMatch(/## Steps/);
  });

  it('need information missing the question or the Ask line', () => {
    expect(error(`${head('need information')}${evidence}\n## Question\n\nWhich branch?\n`)).toMatch(/Ask:/);
    expect(error(`${head('need information')}${evidence}\nAsk: the customer\n`)).toMatch(/## Question/);
  });

  it('a reply missing its draft reply', () => {
    expect(error(`${head('reply')}${evidence}`)).toBe('verdict.md: a reply needs a ## Draft reply section');
  });

  it('close, code fix and escalate need nothing more', () => {
    for (const v of ['close', 'code fix', 'escalate']) expect(ok(`${head(v)}${evidence}`).verdict).toBe(v.replace(' ', '-'));
  });
});

describe('the words', () => {
  it('marks every draft as a draft for a person to send', () => {
    expect(DRAFT_NOTE).toBe('Draft for a person to send: ARIADNE sends nothing');
  });
});

describe('verdictComment: the text of the verdict card in Jira', () => {
  const needInfo = (): string => `${head('need information')}${evidence}\n## Question\n\nWhich branch is it on?\n\nAsk: the customer\n`;
  const reply = (): string => `${head('reply')}${evidence}\n## Draft reply\n\nHello, it is fixed.\n`;
  const cases: [string, string][] = [
    ['close', `${head('close')}${evidence}`],
    ['reply', reply()],
    ['support fix', supportFix()],
    ['code fix', `${head('code fix')}${evidence}`],
    ['escalate', `${head('escalate')}${evidence}`],
    ['need information', needInfo()],
  ];

  for (const [name, md] of cases) {
    it(`${name}: has the verdict line, summary, every evidence item and the next step, and no square bracket`, () => {
      const v = ok(md);
      const text = verdictComment(v);
      expect(text.startsWith(verdictLine(v))).toBe(true);
      expect(text).toContain(`Summary: ${v.summary}`);
      for (const e of v.evidence) expect(text).toContain(`- ${e}`);
      expect(text).toContain(`Next step: ${v.nextStep}`);
      expect(text).not.toMatch(/[[\]]/);
    });
  }

  it('a support fix adds its steps, its check and its draft reply under DRAFT_NOTE', () => {
    const text = verdictComment(ok(supportFix()));
    expect(text).toContain('Steps:\n1. Open the admin screen.\n2. Re-run the import.');
    expect(text).toContain('Check it worked: The report shows the row again.');
    expect(text).toContain(`Draft reply (${DRAFT_NOTE}):\nHello, we re-ran the import. (Add the branch.)`);
  });

  it('a reply carries its draft reply under DRAFT_NOTE; a need-information verdict its question and who to ask', () => {
    expect(verdictComment(ok(reply()))).toContain(`Draft reply (${DRAFT_NOTE}):\nHello, it is fixed.`);
    const text = verdictComment(ok(needInfo()));
    expect(text).toContain('Question: Which branch is it on?');
    expect(text).toContain('Ask: the customer');
    expect(text).not.toContain(DRAFT_NOTE);
  });

  it('a close, code fix or escalate has none of the extra sections', () => {
    for (const v of ['close', 'code fix', 'escalate']) {
      const text = verdictComment(ok(`${head(v)}${evidence}`));
      expect(text).not.toMatch(/Steps:|Check it worked|Draft reply|Question:|Ask:/);
    }
  });

  it('a bracket in any field, a hidden secret included, comes out as parentheses', () => {
    const v: TriageVerdict = { ...ok(supportFix()), summary: 'see [x]', nextStep: 'do [y]', evidence: ['key [hidden] seen'] };
    const text = verdictComment(v);
    expect(text).toContain('Summary: see (x)');
    expect(text).toContain('Next step: do (y)');
    expect(text).toContain('- key (hidden) seen');
    expect(text).not.toMatch(/[[\]]/);
  });
});

// The escalation draft: the seven Tier 3 fields of an escalate verdict (SOP-007 in the t2-daily-workflow skill).
describe('parseVerdict: the escalation draft of an escalate verdict', () => {
  // The t2-daily-workflow skill's table, written out here because the skill lives outside this repo.
  const T2_TABLE: [string, string][] = [
    ['TL;DR', 'customfield_13184'],
    ['Agent Summary', 'customfield_13185'],
    ['Escalation Reason', 'customfield_13186'],
    ['Troubleshooting Performed', 'customfield_13212'],
    ['Issue Environment', 'customfield_13213'],
    ['Expected Outcome', 'customfield_13214'],
    ['Development Details', 'customfield_13215'],
  ];
  const full = (heading = (h: string) => h): string =>
    `${head('escalate')}${evidence}\n` +
    [
      ['TL;DR', 'The export drops a row, so month end is wrong.'],
      ['Agent Summary', 'The nightly export stops one row short.'],
      ['Escalation Reason', 'Needs a code change in the exporter.'],
      ['Troubleshooting Performed', '1. Re-ran the export: same result.\n2. Checked the data: row present.'],
      ['Issue Environment', 'Product X, account 42, web.'],
      ['Expected Outcome', 'Every row appears in the export.'],
      ['Development Details', 'See src/export.ts:42. Reproduce with 3 rows.'],
    ]
      .map(([h, t]) => `## ${heading(h as string)}\n\n${t}\n`)
      .join('\n');

  it('pins the seven field ids and their order to the t2 skill (check 8)', () => {
    expect(ESCALATION_FIELDS.map((f) => [f.label, f.fieldId])).toEqual(T2_TABLE);
  });

  it('keeps all seven texts, trimmed and in the skill order (check 1)', () => {
    const e = ok(full()).escalation;
    expect(e).toEqual({
      tldr: 'The export drops a row, so month end is wrong.',
      agentSummary: 'The nightly export stops one row short.',
      escalationReason: 'Needs a code change in the exporter.',
      troubleshooting: '1. Re-ran the export: same result.\n2. Checked the data: row present.',
      environment: 'Product X, account 42, web.',
      expectedOutcome: 'Every row appears in the export.',
      developmentDetails: 'See src/export.ts:42. Reproduce with 3 rows.',
    });
    expect(escalationGaps(e as EscalationDraft)).toEqual([]);
  });

  it('matches headings without regard to case and with a trailing colon', () => {
    expect(ok(full((h) => `${h.toLowerCase()}:`)).escalation?.tldr).toBe('The export drops a row, so month end is wrong.');
    expect(ok(full((h) => h.toUpperCase())).escalation?.developmentDetails).toBe('See src/export.ts:42. Reproduce with 3 rows.');
  });

  it('hides a secret in a field', () => {
    const md = full().replace('Product X, account 42, web.', 'Product X, token ghp_abcdefghijklmnopqrstuvwxyz0123456789ab.');
    const text = ok(md).escalation?.environment ?? '';
    expect(text).toContain('[hidden]');
    expect(text).not.toContain('ghp_');
  });

  it('cuts a very long field', () => {
    const md = full().replace('Every row appears in the export.', 'x'.repeat(9000));
    expect((ok(md).escalation?.expectedOutcome ?? '').length).toBeLessThanOrEqual(4000);
  });

  it('records a missing, a blank and an all-gap section as gaps, and the rest keep their text (check 2)', () => {
    const md = `${head('escalate')}${evidence}\n## TL;DR\n\n[one sentence]\n\n## Agent Summary\n\n   \n\n## Escalation Reason\n\nNeeds a code change.\n\n## Issue Environment\n\n[account id]\n`;
    const r = parseVerdict(md);
    expect('ok' in r).toBe(true);
    const e = ok(md).escalation as EscalationDraft;
    expect(e).toEqual({
      tldr: null,
      agentSummary: null,
      escalationReason: 'Needs a code change.',
      troubleshooting: null,
      environment: null,
      expectedOutcome: null,
      developmentDetails: null,
    });
    expect(escalationGaps(e)).toEqual(['TL;DR', 'Agent Summary', 'Troubleshooting Performed', 'Issue Environment', 'Expected Outcome', 'Development Details']);
  });

  it('is still ok with no field section at all: seven gaps', () => {
    const e = ok(`${head('escalate')}${evidence}`).escalation as EscalationDraft;
    expect(Object.values(e)).toEqual([null, null, null, null, null, null, null]);
    expect(emptyEscalation()).toEqual(e);
  });

  it('keeps a [...] inside a longer text as written', () => {
    const md = full().replace('Product X, account 42, web.', 'Product X, account [account id], web.');
    expect(ok(md).escalation?.environment).toBe('Product X, account [account id], web.');
  });

  it.each(['close', 'reply', 'support fix', 'code fix', 'need information'])('gives %s no escalation, whatever sections it carries (check 3)', (verdict) => {
    const extra = '\n## Steps\n\n1. One.\n\n## Check it worked\n\nIt works.\n\n## Draft reply\n\nHello.\n\n## Question\n\nWhich branch?\n\nAsk: the customer\n';
    const base = `${head(verdict)}${evidence}${extra}`;
    const withFields = `${base}\n## TL;DR\n\nAn escalation-looking section.\n\n## Agent Summary\n\nMore.\n`;
    const without = parseVerdict(base);
    const withSections = parseVerdict(withFields);
    expect('ok' in withSections && 'escalation' in withSections.ok).toBe(false);
    expect(withSections).toStrictEqual(without);
  });

  it('leaves verdictComment byte-identical: the fields are not part of the Jira card (check 7)', () => {
    const v = ok(full());
    const { escalation: _drop, ...without } = v;
    expect(verdictComment(v)).toBe(verdictComment(without as TriageVerdict));
    expect(verdictComment(v)).not.toContain('month end');
  });

  it('never writes anything: no write call, transition or field write in the module (check 7)', () => {
    const source = readFileSync(new URL('../../src/core/triage.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/twg|transition\(|dispatch|writeJira|fetch\(/i);
    // The ids are written once each, in ESCALATION_FIELDS (the doc comment names the prefix, not an id).
    expect(source.match(/customfield_\d+/g)).toHaveLength(ESCALATION_FIELDS.length);
  });
});
