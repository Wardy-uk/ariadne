import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { JiraWrite } from '../../src/core/job.js';
import type { Exec } from '../../src/runner/exec.js';
import { LABS_FIELD, LABS_YES, PRODUCT_FIELD, jiraMe, readFacts, ticketProduct, ticketSummary, writeJira } from '../../src/runner/jira.js';
import { createJob } from '../../src/core/job.js';

/**
 * A fake twg, answering its own commands as twg 1.5.0 does (probed against ND-615 and an NT, reads only). A route is
 * the command's words before its first flag, plus the ticket: `get ND-7`, `transition ND-7`, `comment create NT-9`.
 * Each call is recorded with its arguments, and a body file's text.
 */
function fakeTwg(routes: Record<string, (args: string[], n: number) => unknown>) {
  const calls: { route: string; args: string[]; file: string | null }[] = [];
  const counts = new Map<string, number>();
  const exec: Exec = async (file, args) => {
    expect(file).toBe('twg');
    expect(args).not.toContain('api');
    expect(args.slice(-4)).toEqual(['-o', 'json', '--output-summary', 'none']);
    const words = args.slice(0, args.findIndex((a) => a.startsWith('-'))).filter((w) => w !== 'jira' && w !== 'workitem');
    const value = (flag: string): string | undefined => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
    const ticket = words.find((w) => /^[A-Z]+-\d+$/.test(w)) ?? value('--id') ?? value('--issue-id') ?? '';
    const route = [...words.filter((w) => w !== ticket), ticket].join(' ').trim();
    const bodyFile = value('--body-file') ?? null;
    calls.push({ route, args, file: bodyFile && existsSync(bodyFile) ? readFileSync(bodyFile, 'utf8') : null });
    const n = (counts.get(route) ?? 0) + 1;
    counts.set(route, n);
    const handler = routes[route];
    const reply = handler ? handler(args, n) : new Error(`no route ${route}`);
    if (reply instanceof Error) return { code: 1, stdout: '', stderr: reply.message };
    return { code: 0, stdout: JSON.stringify(reply), stderr: '' };
  };
  return { exec, calls };
}

const issue = (fields: object) => ({ data: [{ key: 'X', ...fields }] });
const write = (over: Partial<JiraWrite>): JiraWrite => ({ id: 'w', ticket: 'ND-7', kind: 'transition', value: 'In Progress', comment: null, title: 't', state: 'writing', result: null, ...over });
const blocked = { id: '4', name: 'Work cannot be started', toName: 'Blocked' };
const offers = { data: { transitions: [blocked, { id: '5', name: 'Work has begun', toName: 'In Progress' }] } };

describe('writing to Jira', () => {
  it('moves a ticket by the transition to the status asked for, with its comment, and re-reads the status', async () => {
    const { exec, calls } = fakeTwg({
      'transition ND-7': (args) => (args.includes('--transition-id') ? { data: { ok: true } } : offers),
      'get ND-7': () => issue({ status: { name: 'In Progress' } }),
    });
    expect(await writeJira(exec, write({ comment: 'PR for review: https://x/pr/1' }))).toBe('moved to In Progress, with the comment');
    const made = calls.find((c) => c.args.includes('--transition-id'))?.args ?? [];
    expect(made.slice(0, made.indexOf('-o'))).toEqual([
      'jira', 'workitem', 'transition', '--id', 'ND-7', '--transition-id', '5',
      '--transition-comment', 'PR for review: https://x/pr/1', '--transition-comment-format', 'plain',
    ]);
  });

  it('fails, saying what is offered, when no transition reaches the status; and when the status does not hold', async () => {
    const none = fakeTwg({ 'transition ND-7': () => ({ data: { transitions: [blocked] } }), 'get ND-7': () => issue({ status: { name: 'To Do' } }) });
    await expect(writeJira(none.exec, write({}))).rejects.toThrow("ND-7 can't move to In Progress from To Do; it offers Blocked");
    expect(none.calls.some((c) => c.args.includes('--transition-id'))).toBe(false);

    const back = fakeTwg({
      'transition ND-7': (args) => (args.includes('--transition-id') ? { data: {} } : offers),
      'get ND-7': () => issue({ status: { name: 'To Do' } }),
    });
    await expect(writeJira(back.exec, write({}))).rejects.toThrow('ND-7 was moved to In Progress, but now reads To Do');
  });

  it('assigns by account and reads the assignee back', async () => {
    const { exec, calls } = fakeTwg({ 'update ND-7': () => ({ data: {} }), 'get ND-7': () => issue({ assignee: { accountId: 'acc-nick' } }) });
    expect(await writeJira(exec, write({ kind: 'assign', value: 'acc-nick' }))).toBe('assigned, read back');
    expect(calls[0]?.args.slice(0, 7)).toEqual(['jira', 'workitem', 'update', '--id', 'ND-7', '--assignee', 'acc-nick']);
    const wrong = fakeTwg({ 'update ND-7': () => ({ data: {} }), 'get ND-7': () => issue({ assignee: null }) });
    await expect(writeJira(wrong.exec, write({ kind: 'assign', value: 'acc-nick' }))).rejects.toThrow("doesn't read back as assigned");
  });

  it('writes an internal note from a file, never the command line, and reads it back as internal by its id', async () => {
    const note = 'Picked up under ND-7.\n\nNext update by Friday 10:00.';
    const { exec, calls } = fakeTwg({
      'comment create NT-9': () => ({ data: { id: '901' } }),
      'comment query NT-9': () => ({ data: [{ id: '901', created: '2026-12-12T10:00:00.000+0000', jsdPublic: false }, { id: '900', jsdPublic: true }] }),
    });
    expect(await writeJira(exec, write({ kind: 'internal-note', ticket: 'NT-9', value: note }))).toBe('internal note 901 added, read back as internal');
    const create = calls[0];
    expect(create?.args).toContain('--internal');
    expect(create?.args).not.toContain('--visibility-role');
    expect(create?.args.join(' ')).not.toContain('Picked up');
    expect(create?.file).toBe(note);
    // The file is gone once the note is sent.
    expect(existsSync(create?.args[create.args.indexOf('--body-file') + 1] ?? '')).toBe(false);
    expect(calls[1]?.args.slice(0, 9)).toEqual(['jira', 'workitem', 'comment', 'query', '--issue-id', 'NT-9', '--first', '10', '--order-by=-created']);
  });

  it('fails loudly when a note comes back public, as twg cannot make it internal', async () => {
    const { exec } = fakeTwg({
      'comment create NT-9': () => ({ data: { id: '901' } }),
      'comment query NT-9': () => ({ data: [{ id: '901', jsdPublic: true }] }),
    });
    await expect(writeJira(exec, write({ kind: 'internal-note', ticket: 'NT-9', value: 'x' }))).rejects.toThrow(
      "THE NOTE ON NT-9 CAME BACK PUBLIC (comment 901, jsdPublic true). twg can't make a comment internal",
    );
  });

  it('without an id from twg, reads back the newest comment made since the write; and fails when there is none', async () => {
    const at = new Date('2026-12-12T10:00:00Z');
    const found = fakeTwg({
      'comment create NT-9': () => ({ data: {} }),
      'comment query NT-9': () => ({ data: [{ id: '902', created: '2026-12-12T10:00:02.000+0000', jsdPublic: false }] }),
    });
    expect(await writeJira(found.exec, write({ kind: 'internal-note', ticket: 'NT-9', value: 'x' }), () => at)).toBe(
      'internal note 902 added, read back as internal',
    );
    const lost = fakeTwg({
      'comment create NT-9': () => ({ data: {} }),
      'comment query NT-9': () => ({ data: [{ id: '800', created: '2026-12-01T09:00:00.000+0000', jsdPublic: false }] }),
    });
    await expect(writeJira(lost.exec, write({ kind: 'internal-note', ticket: 'NT-9', value: 'x' }), () => at)).rejects.toThrow(
      "can't be found to read back",
    );
  });

  it('writes a finding on an ND ticket as an ordinary comment (no --internal), from a file, and reads it back', async () => {
    const text = 'Asked: how many members?\n\nFound: 42.';
    const { exec, calls } = fakeTwg({
      'comment create ND-7': () => ({ data: { id: '55' } }),
      'comment query ND-7': () => ({ data: [{ id: '55', created: '2026-12-14T10:00:00.000+0000' }] }),
    });
    expect(await writeJira(exec, write({ kind: 'comment', ticket: 'ND-7', value: text }))).toBe('comment 55 added, read back');
    const create = calls[0];
    expect(create?.args).not.toContain('--internal');
    expect(create?.args.join(' ')).not.toContain('Asked');
    expect(create?.file).toBe(text);
    expect(existsSync(create?.args[create.args.indexOf('--body-file') + 1] ?? '')).toBe(false);
  });

  it('refuses a plain comment on any ticket not in ND, before it reaches twg: a customer-facing ticket gets an internal note', async () => {
    const { exec, calls } = fakeTwg({});
    for (const ticket of ['NT-9', 'ABC-1', 'nd-7', 'ND-7x']) {
      await expect(writeJira(exec, write({ kind: 'comment', ticket, value: 'x' }))).rejects.toThrow(/only ND tickets take one/);
    }
    expect(calls).toEqual([]);
  });

  it('a finding`s internal note on an NT is written with --internal and fails loudly if it reads back public', async () => {
    const ok = fakeTwg({
      'comment create NT-9': () => ({ data: { id: '901' } }),
      'comment query NT-9': () => ({ data: [{ id: '901', jsdPublic: false }] }),
    });
    expect(await writeJira(ok.exec, write({ kind: 'internal-note', ticket: 'NT-9', value: 'Finding: 42 members.' }))).toContain('read back as internal');
    expect(ok.calls[0]?.args).toContain('--internal');
    const bad = fakeTwg({
      'comment create NT-9': () => ({ data: { id: '902' } }),
      'comment query NT-9': () => ({ data: [{ id: '902', jsdPublic: true }] }),
    });
    await expect(writeJira(bad.exec, write({ kind: 'internal-note', ticket: 'NT-9', value: 'Finding' }))).rejects.toThrow('CAME BACK PUBLIC');
  });

  it('adds yes to Worked on by Labs, keeping what it had, and reads it back; or leaves it if it is already yes', async () => {
    let set: { id: string }[] | null = [{ id: '777' }];
    const { exec, calls } = fakeTwg({
      'get NT-9': () => issue({ [LABS_FIELD]: set }),
      'update NT-9': (args) => {
        set = (JSON.parse(args[args.indexOf('--fields-json') + 1] ?? '{}') as Record<string, { id: string }[]>)[LABS_FIELD] ?? null;
        return { data: {} };
      },
    });
    expect(await writeJira(exec, write({ kind: 'labs', ticket: 'NT-9', value: 'yes' }))).toBe('Worked on by Labs set to yes');
    expect(set).toEqual([{ id: '777' }, { id: LABS_YES }]);
    expect(await writeJira(exec, write({ kind: 'labs', ticket: 'NT-9', value: 'yes' }))).toBe('Worked on by Labs was already yes');
    expect(calls.filter((c) => c.route === 'update NT-9')).toHaveLength(1);
  });

  it('turns a refusal into what twg said', async () => {
    const { exec } = fakeTwg({ 'update ND-7': () => new Error('You do not have permission to assign issues') });
    await expect(writeJira(exec, write({ kind: 'assign', value: 'acc' }))).rejects.toThrow('You do not have permission to assign issues');
  });
});

describe('reading the facts to draft from', () => {
  const job = (ticketKey: string) =>
    createJob({ id: 'job-1', request: 'r', kind: 'ticket', ticketKey, repoPath: 'C:/r', baseBranch: 'main' }, '2026-12-12T10:00:00Z');

  it('reads who Nick is from twg user get', async () => {
    const { exec } = fakeTwg({ 'user get': () => ({ data: { accountId: 'acc-nick', name: 'Nick Ward' } }) });
    expect(await jiraMe(exec)).toEqual({ accountId: 'acc-nick', name: 'Nick Ward' });
  });

  it('reads an ND ticket once, by named fields, with its linked NTs', async () => {
    const { exec, calls } = fakeTwg({
      'get ND-7': () =>
        issue({ status: { name: 'To Do' }, assignee: null, issuelinks: [{ inwardIssue: { key: 'NT-9' } }, { outwardIssue: { key: 'APPS-1' } }, { outwardIssue: { key: 'NT-9' } }] }),
    });
    const me = { accountId: 'acc', name: 'Nick' };
    expect(await readFacts(exec, job('ND-7'), me)).toEqual({ me, nd: { key: 'ND-7', status: 'To Do', assigneeId: null }, nts: ['NT-9'] });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args.slice(0, 6)).toEqual(['jira', 'workitem', 'get', 'ND-7', '--fields', 'status,assignee,issuelinks']);
  });

  it('reads nothing for an NT ticket or any other', async () => {
    const { exec, calls } = fakeTwg({});
    const me = { accountId: 'acc', name: 'Nick' };
    expect(await readFacts(exec, job('NT-4'), me)).toEqual({ me, nd: null, nts: ['NT-4'] });
    expect(await readFacts(exec, job('ABC-1'), me)).toEqual({ me, nd: null, nts: [] });
    expect(calls).toEqual([]);
  });
});

describe('the product a ticket is about', () => {
  const product = (value: string | null, links: object[] = []) => issue({ [PRODUCT_FIELD]: value === null ? null : { value }, issuelinks: links });

  it("takes an ND ticket's product from its first linked NT that names one, reading only that field", async () => {
    const { exec, calls } = fakeTwg({
      'get ND-7': () => product(null, [{ inwardIssue: { key: 'NT-1' } }, { outwardIssue: { key: 'NT-2' } }, { inwardIssue: { key: 'ND-3' } }]),
      'get NT-1': () => product('Not A Nurtur Product'),
      'get NT-2': () => product('Members Hub'),
    });
    expect(await ticketProduct(exec, 'ND-7')).toBe('Members Hub');
    expect(calls.map((c) => `${c.route} ${c.args[c.args.indexOf('--fields') + 1] ?? ''}`)).toEqual([
      `get ND-7 ${PRODUCT_FIELD},issuelinks`,
      `get NT-1 ${PRODUCT_FIELD}`,
      `get NT-2 ${PRODUCT_FIELD}`,
    ]);
  });

  it("takes an NT ticket's own product, and reads nothing for a key that is neither ND nor NT", async () => {
    const { exec, calls } = fakeTwg({ 'get NT-4': () => product('Yomdel') });
    expect(await ticketProduct(exec, 'NT-4')).toBe('Yomdel');
    expect(await ticketProduct(exec, 'ABC-1')).toBeNull();
    expect(calls).toHaveLength(1);
  });
});

describe("a ticket's summary, for a ticket job's title", () => {
  it('reads the summary field only, once', async () => {
    const { exec, calls } = fakeTwg({ 'get ND-615': () => issue({ summary: ' Update admin Node version ' }) });
    expect(await ticketSummary(exec, 'ND-615')).toBe('Update admin Node version');
    expect(calls.map((c) => c.args.slice(0, c.args.indexOf('-o')))).toEqual([['jira', 'workitem', 'get', 'ND-615', '--fields', 'summary']]);
  });

  it('fails when the read fails, so the caller can fall back to the key alone', async () => {
    const { exec } = fakeTwg({});
    await expect(ticketSummary(exec, 'ND-615')).rejects.toThrow();
  });
});
