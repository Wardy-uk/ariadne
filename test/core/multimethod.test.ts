// The method's contract for a job across repos (D41, MR6), pure: brief.md's `## Repos` (understand's proposal and the order),
// each finding's `Repo:` line and the review's `## Contract check`. The method's own examples are run through the parsers
// here, so a skill that drifts from what the app reads fails.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { affectedRepos, contractCheckOf, parseBriefRepos, parseContractCheck, parseFindingRepos, proposalLines } from '../../src/core/multimethod.js';
import { METHOD_DIR, skillFile } from '../../src/runner/prompts.js';

const KNOWN = ['web', 'api', 'shared'];
const brief = (repos: string): string => `Title: A change\nSummary: s\nOutcome: change\nWhy: small\n\n## Repos\n\n${repos}\n\n## Files\n\n- web:src/a.ts (~3 lines)\n\nVisible change: no\n`;
const ok = (text: string, known: readonly string[] = KNOWN) => {
  const r = parseBriefRepos(text, known);
  if (r === null || 'error' in r) throw new Error(JSON.stringify(r));
  return r.ok;
};

describe('a brief with ## Repos', () => {
  it('has none in a single-repo brief, which reads as before', () => {
    expect(parseBriefRepos('Title: x\n\n## Files\n\n- src/a.ts (~3 lines)\n\nVisible change: no\n', KNOWN)).toBeNull();
    expect(parseBriefRepos('', KNOWN)).toBeNull();
  });

  it('parses to the repo list the card will show: merge order, roles, after and why', () => {
    const p = ok(brief('- web (primary): the screen that shows the new field\n- api (extra, after: web): serves the field'));
    expect(p.repos).toEqual([
      { name: 'web', role: 'primary', after: null, why: 'the screen that shows the new field' },
      { name: 'api', role: 'extra', after: 'web', why: 'serves the field' },
    ]);
    expect(proposalLines(p)).toEqual(['1. web (primary): the screen that shows the new field', '2. api (extra, after web): serves the field']);
  });

  it('puts the repos in the merge order the after lines give, not the order they were listed in', () => {
    const p = ok(brief('- web (primary, after: api)\n- api (extra, after: shared)\n- shared (extra)'));
    expect(p.repos.map((r) => r.name)).toEqual(['shared', 'api', 'web']);
    // A repo that names no after keeps its place in the list: the order is never guessed.
    expect(ok(brief('- web (primary)\n- api (extra)\n- shared (extra, after: web)')).repos.map((r) => r.name)).toEqual(['web', 'api', 'shared']);
  });

  it('takes the why from a line under the item, and the name in any case, as the app knows it', () => {
    const p = ok(brief('- `WEB` (Primary)\n  Why: it renders the field\n- Api (extra, After: `web`) - serves it'));
    expect(p.repos).toEqual([
      { name: 'web', role: 'primary', after: null, why: 'it renders the field' },
      { name: 'api', role: 'extra', after: 'web', why: 'serves it' },
    ]);
  });

  it('is an error naming a repo the app does not know, in the list or in an after', () => {
    expect(parseBriefRepos(brief('- web (primary)\n- billing (extra, after: web)'), KNOWN)).toEqual({
      error: expect.stringContaining('names "billing", which is not a repo ARIADNE knows (it knows: web, api, shared)'),
    });
    expect(parseBriefRepos(brief('- web (primary)\n- api (extra, after: billing)'), KNOWN)).toEqual({ error: expect.stringContaining('"billing", which is not a repo ARIADNE knows') });
  });

  it('is an error for a known repo an after names that the list lacks, a loop, a repo twice, no or two primaries, and four repos', () => {
    const err = (repos: string, known: readonly string[] = [...KNOWN, 'db']): string => {
      const r = parseBriefRepos(brief(repos), known);
      if (r === null || !('error' in r)) throw new Error(`no error for ${repos}`);
      return r.error;
    };
    expect(err('- web (primary)\n- api (extra, after: shared)')).toContain('says api is after shared, which is not in the list');
    expect(err('- web (primary, after: api)\n- api (extra, after: web)')).toContain('"after:" loop');
    expect(err('- web (primary, after: web)')).toContain('after itself');
    expect(err('- web (primary)\n- WEB (extra)')).toContain('lists web twice');
    expect(err('- web (extra)\n- api (extra)')).toContain('has no primary repo');
    expect(err('- web (primary)\n- api (primary)')).toContain('has 2 primary repos');
    expect(err('- web (primary)\n- api (extra)\n- shared (extra)\n- db (extra)')).toContain('lists 4 repos: a job has at most 3');
    expect(err('- web')).toContain('is not "- name (primary)"');
    expect(err('')).toContain('lists no repo');
  });

  it('ignores a ## Repos inside a code block, and stops at the next heading', () => {
    expect(parseBriefRepos('## Notes\n\n```\n## Repos\n- nowhere (primary)\n```\n', KNOWN)).toBeNull();
    const p = ok('## Repos\n- web (primary)\n\n## Files\n- billing (extra)\n');
    expect(p.repos.map((r) => r.name)).toEqual(['web']);
  });

  it("is the example understand's skill gives, as written", () => {
    const text = readFileSync(skillFile(METHOD_DIR, 'understand'), 'utf8').replace(/\r\n/g, '\n');
    const example = /```\n(## Repos\n[\s\S]*?)```/.exec(text)?.[1] ?? '';
    expect(example).toContain('(extra, after: web)');
    expect(ok(example, ['web', 'api']).repos.map((r) => `${r.name}:${r.role}:${r.after}`)).toEqual(['web:primary:null', 'api:extra:web']);
  });
});

const findings = (body: string): string => `# Findings\n\n${body}\n\nTests: \`npm test\` 4 passed\nOpen findings: 0\n`;
const finding = (n: number, repo: string | null, state: 'open' | 'cleared' = 'open'): string =>
  `## ${n}. A thing is wrong (${state})\n${repo === null ? '' : `Repo: ${repo}\n`}Where: src/x.ts:4\nWhy: it fails\nTest: test/x.test.ts\n`;

describe('findings carry a repo', () => {
  it('reads each numbered finding with its Repo line, and no other heading as a finding', () => {
    const text = findings(`${finding(1, 'API')}\n${finding(2, 'web', 'cleared')}\n${finding(3, null)}\n## Contract check\n- x: ok`);
    expect(parseFindingRepos(text, ['web', 'api'])).toEqual([
      { n: 1, title: 'A thing is wrong', open: true, repo: 'api' },
      { n: 2, title: 'A thing is wrong', open: false, repo: 'web' },
      { n: 3, title: 'A thing is wrong', open: true, repo: null },
    ]);
  });

  it('names the repos with an open finding, in the job\'s order; a finding with no repo could be in any', () => {
    const repos = ['web', 'api'];
    expect(affectedRepos(findings(`${finding(1, 'api')}\n${finding(2, 'web', 'cleared')}`), repos)).toEqual(['api']);
    expect(affectedRepos(findings(`${finding(1, 'api')}\n${finding(2, 'web')}`), repos)).toEqual(['web', 'api']);
    expect(affectedRepos(findings(`${finding(1, 'api')}\n${finding(2, null)}`), repos)).toEqual(['web', 'api']);
    expect(affectedRepos(findings(finding(1, 'web', 'cleared')), repos)).toEqual([]);
    // A repo the job lacks names none of them.
    expect(affectedRepos(findings(finding(1, 'billing')), repos)).toEqual(['web', 'api']);
  });
});

describe('the contract check', () => {
  const repos = ['web', 'api'];
  const mismatch = (): string =>
    findings(
      `${finding(1, 'web', 'cleared')}\n${finding(2, 'api')}\n## Contract check\n` +
        '- GET /api/users response: api src/users.ts:41 (changes it); web src/user-card.ts:12 (uses it): ok\n' +
        '- the plan field type: api src/types.ts:8 (changes it); web src/plan.ts:30 (uses it): mismatch, finding 2\n',
    );

  it('is required: no section is a problem, an empty one too', () => {
    expect(contractCheckOf(findings(finding(1, 'web')), repos)).toMatchObject({ present: false, problem: expect.stringContaining('no "## Contract check"') });
    expect(contractCheckOf(findings('## Contract check\n\nnothing here'), repos)).toMatchObject({ present: true, problem: expect.stringContaining('lists no contract') });
  });

  it('lists a mismatch as a finding for the repo at fault', () => {
    const r = contractCheckOf(mismatch(), repos);
    expect(r.problem).toBeNull();
    expect(r.mismatches).toEqual([{ contract: 'the plan field type', finding: 2, repo: 'api' }]);
    expect(parseFindingRepos(mismatch(), repos).filter((f) => f.open).map((f) => f.repo)).toEqual(['api']);
    expect(affectedRepos(mismatch(), repos)).toEqual(['api']);
  });

  it('refuses a mismatch with no open finding, or whose finding names no repo', () => {
    const none = findings('## Contract check\n- the plan field type: api a.ts:1; web b.ts:2: mismatch');
    expect(contractCheckOf(none, repos).problem).toContain('a mismatch is a finding');
    const cleared = findings(`${finding(2, 'api', 'cleared')}\n## Contract check\n- t: a; b: mismatch, finding 2`);
    expect(contractCheckOf(cleared, repos).problem).toContain('no open finding');
    const unnamed = findings(`${finding(2, null)}\n## Contract check\n- t: a; b: mismatch, finding 2`);
    expect(contractCheckOf(unnamed, repos).problem).toContain('names no repo');
  });

  it('takes "none" and a mismatch word inside a name or a why as no mismatch', () => {
    expect(contractCheckOf(findings('## Contract check\n- none: no contract crosses these repos, so no mismatch is possible'), repos)).toMatchObject({ problem: null, mismatches: [] });
    expect(parseContractCheck(findings('## Contract check\n- the mismatch handler: web a.ts:1; api b.ts:2: ok')).contracts[0]).toMatchObject({ mismatch: false });
  });

  it("is the example the review skill gives, as written: the app reads it, and its mismatch is a finding for api", () => {
    const text = readFileSync(skillFile(METHOD_DIR, 'review'), 'utf8').replace(/\r\n/g, '\n');
    const example = (/^ *````\n( *## Contract check\n[\s\S]*?)^ *````/m.exec(text)?.[1] ?? '').replace(/^ {3}/gm, '');
    expect(example).toContain('mismatch, finding 2');
    expect(parseContractCheck(example).contracts.map((c) => c.mismatch)).toEqual([false, true]);
    expect(parseContractCheck(example).contracts[1]?.finding).toBe(2);
    expect(contractCheckOf(`${finding(2, 'api')}\n${example}`, repos).mismatches).toEqual([{ contract: 'the `plan` field\'s type', finding: 2, repo: 'api' }]);
  });
});
