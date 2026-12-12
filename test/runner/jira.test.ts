import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { JiraWrite } from '../../src/core/job.js';
import type { Exec } from '../../src/runner/exec.js';
import { JIRA_CLOUD_ID, LABS_FIELD, LABS_YES, PRODUCT_FIELD, adf, readFacts, ticketProduct, writeJira } from '../../src/runner/jira.js';
import { createJob } from '../../src/core/job.js';

interface Call {
  method: string;
  path: string;
  body: unknown;
}

/** A fake `twg api`: answers each call from the routes, by method and path, and records each with its body. */
function fakeJira(routes: Record<string, (call: Call, n: number) => { status: number; body?: unknown }>) {
  const calls: Call[] = [];
  const counts = new Map<string, number>();
  const exec: Exec = async (file, args) => {
    expect(file).toBe('twg');
    expect(args[0]).toBe('api');
    const method = args[args.indexOf('-X') + 1] ?? '';
    const url = args.find((a) => a.startsWith('/ex/jira/')) ?? '';
    const path = url.replace(`/ex/jira/${JIRA_CLOUD_ID}/rest/api/3`, '');
    const input = args.indexOf('--input');
    const body = input === -1 ? undefined : (JSON.parse(readFileSync(args[input + 1] ?? '', 'utf8')) as unknown);
    const call = { method, path, body };
    calls.push(call);
    const key = `${method} ${path}`;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    const route = routes[key];
    const reply = route ? route(call, n) : { status: 404, body: { errorMessages: [`no route ${key}`] } };
    return { code: reply.status < 300 ? 0 : 1, stdout: JSON.stringify({ data: { status: reply.status, body: reply.body ?? null } }), stderr: '' };
  };
  return { exec, calls };
}

const write = (over: Partial<JiraWrite>): JiraWrite => ({ id: 'w', ticket: 'ND-7', kind: 'transition', value: 'In Progress', comment: null, title: 't', state: 'writing', result: null, ...over });

describe('writing to Jira', () => {
  it('moves a ticket by the transition to the status asked for, with its comment, and re-reads the status', async () => {
    const { exec, calls } = fakeJira({
      'GET /issue/ND-7/transitions': () => ({ status: 200, body: { transitions: [{ id: '4', name: 'Block', to: { name: 'Blocked' } }, { id: '5', name: 'Work has begun', to: { name: 'In Progress' } }] } }),
      'POST /issue/ND-7/transitions': () => ({ status: 204 }),
      'GET /issue/ND-7?fields=status': () => ({ status: 200, body: { key: 'ND-7', fields: { status: { name: 'In Progress' } } } }),
    });
    expect(await writeJira(exec, write({ comment: 'PR for review: https://x/pr/1' }))).toBe('moved to In Progress, with the comment');
    expect(calls[1]?.body).toEqual({ transition: { id: '5' }, update: { comment: [{ add: { body: adf('PR for review: https://x/pr/1') } }] } });
  });

  it('fails, saying what is offered, when no transition reaches the status; and when the status does not hold', async () => {
    const offers = { status: 200, body: { transitions: [{ id: '4', name: 'Block', to: { name: 'Blocked' } }] } };
    const status = { status: 200, body: { key: 'ND-7', fields: { status: { name: 'To Do' } } } };
    const none = fakeJira({ 'GET /issue/ND-7/transitions': () => offers, 'GET /issue/ND-7?fields=status': () => status });
    await expect(writeJira(none.exec, write({}))).rejects.toThrow("ND-7 can't move to In Progress from To Do; it offers Blocked");
    expect(none.calls.some((c) => c.method === 'POST')).toBe(false);

    const back = fakeJira({
      'GET /issue/ND-7/transitions': () => ({ status: 200, body: { transitions: [{ id: '5', name: 'Go', to: { name: 'In Progress' } }] } }),
      'POST /issue/ND-7/transitions': () => ({ status: 204 }),
      'GET /issue/ND-7?fields=status': () => status,
    });
    await expect(writeJira(back.exec, write({}))).rejects.toThrow('ND-7 was moved to In Progress, but now reads To Do');
  });

  it('writes an internal note through the JSM property, never a visibility role, and reads it back as internal', async () => {
    const { exec, calls } = fakeJira({
      'POST /issue/NT-9/comment': () => ({ status: 201, body: { id: '501', jsdPublic: false } }),
      'GET /issue/NT-9/comment/501?expand=properties': () => ({ status: 200, body: { id: '501', jsdPublic: false } }),
    });
    expect(await writeJira(exec, write({ ticket: 'NT-9', kind: 'internal-note', value: 'Picked up.' }))).toBe('internal note 501 added, read back as internal');
    expect(calls[0]?.body).toEqual({ body: adf('Picked up.'), properties: [{ key: 'sd.public.comment', value: { internal: true } }] });
    expect(JSON.stringify(calls[0]?.body)).not.toContain('visibility');
  });

  it('makes a note that came back public internal at once, and fails loudly so Nick hears first', async () => {
    const { exec, calls } = fakeJira({
      'POST /issue/NT-9/comment': () => ({ status: 201, body: { id: '502' } }),
      'GET /issue/NT-9/comment/502?expand=properties': (_c, n) => ({ status: 200, body: { id: '502', jsdPublic: n === 1 } }),
      'PUT /comment/502/properties/sd.public.comment': () => ({ status: 200 }),
    });
    await expect(writeJira(exec, write({ ticket: 'NT-9', kind: 'internal-note', value: 'Picked up.' }))).rejects.toThrow(
      'THE NOTE ON NT-9 CAME BACK PUBLIC (comment 502, jsdPublic true). It has now been made internal.',
    );
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ internal: true });
  });

  it('says so when a public note could not be made internal', async () => {
    const { exec } = fakeJira({
      'POST /issue/NT-9/comment': () => ({ status: 201, body: { id: '503' } }),
      'GET /issue/NT-9/comment/503?expand=properties': () => ({ status: 200, body: { id: '503', jsdPublic: true } }),
      'PUT /comment/503/properties/sd.public.comment': () => ({ status: 200 }),
    });
    await expect(writeJira(exec, write({ ticket: 'NT-9', kind: 'internal-note', value: 'x' }))).rejects.toThrow('It is STILL PUBLIC');
  });

  it('sets Worked on by Labs and reads it back, or leaves it if it is already yes', async () => {
    const field = (on: boolean) => ({ status: 200, body: { key: 'NT-9', fields: { [LABS_FIELD]: on ? [{ id: LABS_YES }] : null } } });
    const set = fakeJira({ [`GET /issue/NT-9?fields=${LABS_FIELD}`]: (_c, n) => field(n > 1), 'PUT /issue/NT-9': () => ({ status: 204 }) });
    expect(await writeJira(set.exec, write({ ticket: 'NT-9', kind: 'labs', value: 'yes' }))).toBe('Worked on by Labs set to yes');
    expect(set.calls.find((c) => c.method === 'PUT')?.body).toEqual({ update: { [LABS_FIELD]: [{ add: { id: LABS_YES } }] } });
    const already = fakeJira({ [`GET /issue/NT-9?fields=${LABS_FIELD}`]: () => field(true) });
    expect(await writeJira(already.exec, write({ ticket: 'NT-9', kind: 'labs', value: 'yes' }))).toBe('Worked on by Labs was already yes');
    expect(already.calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('turns a refusal into its reason', async () => {
    const { exec } = fakeJira({ 'PUT /issue/ND-7/assignee': () => ({ status: 400, body: { errors: { accountId: 'not assignable' } } }) });
    await expect(writeJira(exec, write({ kind: 'assign', value: 'acc' }))).rejects.toThrow('Jira said 400 to PUT /issue/ND-7/assignee: accountId: not assignable');
  });
});

describe('reading the facts to draft from', () => {
  const me = { accountId: 'acc', name: 'Nick Ward' };
  const job = (ticketKey: string) => createJob({ id: 'j', request: 'r', kind: 'ticket', ticketKey, repoPath: 'C:/r', baseBranch: 'main' }, '2026-12-12T10:00:00Z');

  it('reads an ND ticket once, by named fields, with its linked NTs', async () => {
    const { exec, calls } = fakeJira({
      'GET /issue/ND-7?fields=status,assignee,issuelinks': () => ({
        status: 200,
        body: { key: 'ND-7', fields: { status: { name: 'To Do' }, assignee: null, issuelinks: [{ inwardIssue: { key: 'NT-9' } }, { outwardIssue: { key: 'TPJ-1' } }] } },
      }),
    });
    expect(await readFacts(exec, job('ND-7'), me)).toEqual({ me, nd: { key: 'ND-7', status: 'To Do', assigneeId: null }, nts: ['NT-9'] });
    expect(calls).toHaveLength(1);
  });

  it('reads nothing for an NT ticket or any other', async () => {
    const { exec, calls } = fakeJira({});
    expect(await readFacts(exec, job('NT-9'), me)).toEqual({ me, nd: null, nts: ['NT-9'] });
    expect(await readFacts(exec, job('ABC-1'), me)).toEqual({ me, nd: null, nts: [] });
    expect(calls).toEqual([]);
  });
});

describe('the document format', () => {
  it('makes paragraphs, line breaks and links', () => {
    expect(adf('One\ntwo https://x/1\n\nThree')).toEqual({
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'One' },
            { type: 'hardBreak' },
            { type: 'text', text: 'two ' },
            { type: 'text', text: 'https://x/1', marks: [{ type: 'link', attrs: { href: 'https://x/1' } }] },
          ],
        },
        { type: 'paragraph', content: [{ type: 'text', text: 'Three' }] },
      ],
    });
  });
});

describe('the product a ticket is about', () => {
  const product = (value: string | null, links: object[] = []) => ({
    status: 200,
    body: { fields: { [PRODUCT_FIELD]: value === null ? null : { value }, issuelinks: links } },
  });

  it('takes an ND ticket\'s product from its first linked NT that names one, reading only that field', async () => {
    const { exec, calls } = fakeJira({
      [`GET /issue/ND-7?fields=${PRODUCT_FIELD},issuelinks`]: () => product(null, [{ inwardIssue: { key: 'NT-1' } }, { outwardIssue: { key: 'NT-2' } }, { inwardIssue: { key: 'ND-3' } }]),
      [`GET /issue/NT-1?fields=${PRODUCT_FIELD}`]: () => product('Not A Nurtur Product'),
      [`GET /issue/NT-2?fields=${PRODUCT_FIELD}`]: () => product('Members Hub'),
    });
    expect(await ticketProduct(exec, 'ND-7')).toBe('Members Hub');
    expect(calls.map((c) => c.path)).toEqual([`/issue/ND-7?fields=${PRODUCT_FIELD},issuelinks`, `/issue/NT-1?fields=${PRODUCT_FIELD}`, `/issue/NT-2?fields=${PRODUCT_FIELD}`]);
  });

  it('takes an NT ticket\'s own product, and reads nothing for a key that is neither ND nor NT', async () => {
    const { exec, calls } = fakeJira({ [`GET /issue/NT-4?fields=${PRODUCT_FIELD}`]: () => product('Yomdel') });
    expect(await ticketProduct(exec, 'NT-4')).toBe('Yomdel');
    expect(await ticketProduct(exec, 'ABC-1')).toBeNull();
    expect(calls).toHaveLength(1);
  });
});
