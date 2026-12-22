// The ARIADNE MCP server (src/mcp.ts): its tools, and each call through the real control endpoint (controlRoute and
// control() over HTTP on 127.0.0.1) to a real store and Projects, with a stand-in runner that records what is pressed.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { windowActions } from '../src/app/actions.js';
import { control, controlRoute } from '../src/control.js';
import { createJob } from '../src/core/job.js';
import { JOB_SESSION_REFUSED, JOB_SESSION_VAR, RULES, ruleOfCommand } from '../src/core/reach.js';
import { NOT_RUNNING, TOOLS, callTool, controlCall, handleMessage } from '../src/mcp.js';
import { Projects } from '../src/runner/projects.js';
import type { Runner } from '../src/runner/runner.js';
import { Store } from '../src/store/store.js';

const AT = '2026-12-12T10:00:00.000Z';
const NAME = 'Projects in ARIADNE';
const TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const SECRET = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';

/** Arguments that make a valid call of each tool. */
const SAMPLE: Record<string, Record<string, unknown>> = {
  read_jobs: {},
  read_job: { job: 'job-1' },
  read_runs: { job: 'job-1' },
  read_waits: {},
  read_projects: {},
  read_queue: {},
  read_goals: {},
  read_job_file: { job: 'job-1', file: 'findings' },
  read_approvals: { job: 'job-1' },
  read_jira_writes: { job: 'job-1' },
  read_cost: {},
  read_repos_json: {},
  read_feedback_json: {},
  plan_add_item: { project: NAME, request: 'Add it', repo: 'r1', doneWhen: 'it is there' },
  plan_edit_item: { project: NAME, item: 'D2', request: 'Do two, better' },
  plan_move_item: { project: NAME, item: 'D2', step: 'down' },
  plan_skip_item: { project: NAME, item: 'D2' },
  plan_set_keep_going: { project: NAME, on: true },
  plan_unqueue_item: { project: NAME, item: 'D2' },
  plan_add_repo: { folder: 'C:/r/new', kind: 'personal' },
  plan_set_repo_field: { repo: 'r1', field: 'trunk', value: 'main' },
  plan_set_feedback_field: { field: 'issueType', value: 'Task' },
  act_start_item: { project: NAME, item: 'D2' },
  act_answer_question: { job: 'job-1', answer: 'Use the second one.\nThen stop.' },
  act_approve_plan: { job: 'job-1' },
  act_send_plan_back: { job: 'job-1', note: 'Smaller, please' },
  act_approve_prompt: { approval: 'ap-1' },
  act_deny_prompt: { approval: 'ap-1' },
  act_open_pr: { job: 'job-1' },
  act_findings_decision: { job: 'job-1', choice: 'open-pr-anyway' },
  act_merge: { job: 'job-1' },
  act_deploy: { job: 'job-1', choice: 'yes' },
  act_size_decision: { job: 'job-1', choice: 'carry-on' },
  act_restart_now: { job: 'job-1' },
};

const reads = TOOLS.filter((t) => t.tier === 'read');
const acts = TOOLS.filter((t) => t.tier === 'act');

describe('the tools', () => {
  it('lists every tool over MCP, each named and annotated by its tier, with a sample here', async () => {
    const init = (await handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, async () => '', '1.0', {})) as { result: { protocolVersion: string; serverInfo: { name: string } } };
    expect(init.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'ariadne' } });
    expect(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, async () => '', '1.0', {})).toBeNull();
    const list = (await handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, async () => '', '1.0', {})) as { result: { tools: { name: string; annotations: { readOnlyHint: boolean; destructiveHint: boolean } }[] } };
    const names = list.result.tools.map((t) => t.name);
    expect(names).toEqual(TOOLS.map((t) => t.name));
    expect(names.sort()).toEqual(Object.keys(SAMPLE).sort());
    for (const t of list.result.tools) {
      expect(t.name.startsWith(`${TOOLS.find((d) => d.name === t.name)?.tier}_`)).toBe(true);
      expect(t.annotations.readOnlyHint).toBe(t.name.startsWith('read_'));
      expect(t.annotations.destructiveHint).toBe(t.name.startsWith('act_'));
    }
    expect(names).toEqual(expect.arrayContaining(['read_waits', 'plan_add_item', 'plan_edit_item', 'plan_move_item', 'plan_skip_item', 'plan_set_keep_going', 'act_start_item', 'act_merge', 'act_restart_now']));
  });

  it('every act tool says in words that it presses the card; no read or plan tool does', () => {
    for (const t of acts) expect(t.description, t.name).toMatch(/^Presses /);
    for (const t of TOOLS.filter((d) => d.tier !== 'act')) expect(t.description, t.name).not.toMatch(/Presses/);
    for (const t of reads) expect(t.description, t.name).toContain('Reads only: changes nothing and presses no card.');
  });

  it("each tool's command is a row of its own tier in the shared table, so no read tool can reach a pressing verb", () => {
    for (const t of TOOLS) {
      const line = t.line(SAMPLE[t.name] ?? {});
      expect(typeof line, t.name).toBe('string');
      const [verb = '', ...rest] = String(line).split(/\s+/);
      const id = ruleOfCommand(verb, rest);
      expect(id, t.name).not.toBeNull();
      expect(RULES[id!].tier, t.name).toBe(t.tier);
      expect(RULES[id!].from, t.name).toContain('mcp');
    }
  });

  it('a missing or bad argument is refused before anything is sent', async () => {
    const sent: string[] = [];
    const call = async (line: string): Promise<string> => (sent.push(line), 'ok');
    expect(await callTool('act_merge', {}, call, {})).toEqual({ text: 'job is required, as one word', isError: true });
    expect(await callTool('act_findings_decision', { job: 'j', choice: 'maybe' }, call, {})).toMatchObject({ isError: true });
    expect(await callTool('act_merge', { job: 'job-1 ; quit' }, call, {})).toMatchObject({ isError: true });
    expect(await callTool('nope', {}, call, {})).toEqual({ text: 'there is no tool called nope', isError: true });
    expect(sent).toEqual([]);
  });
});

describe('ARIADNE not running', () => {
  it('every tool says so and nothing is done, whether there is no control.json or nothing listens on its port', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-loop-mcp-off-'));
    try {
      const none = controlCall(dir, {});
      for (const t of TOOLS) expect(await callTool(t.name, SAMPLE[t.name], none, {}), t.name).toEqual({ text: NOT_RUNNING, isError: true });
      // A control.json left by an app that has quit: its port is closed.
      const server = createServer();
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as AddressInfo).port;
      await new Promise<void>((r) => server.close(() => r()));
      writeFileSync(join(dir, 'control.json'), JSON.stringify({ port, token: TOKEN, pid: 1 }));
      const stale = controlCall(dir, {});
      for (const t of TOOLS) expect((await callTool(t.name, SAMPLE[t.name], stale, {})).text, t.name).toBe(NOT_RUNNING);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('through the control endpoint', () => {
  let dir: string;
  let store: Store;
  let server: Server;
  let pressed: { call: string; args: unknown[] }[];
  let ran: string[];
  let runner: Runner;
  let projects: Projects;

  const recorder = (name: string, answer: unknown = null) => (...args: unknown[]) => (pressed.push({ call: name, args }), answer);

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'work-loop-mcp-'));
    store = new Store(join(dir, 'jobs.sqlite'));
    mkdirSync(join(dir, 'projects'));
    writeFileSync(
      join(dir, 'projects', 'p.json'),
      JSON.stringify({ name: NAME, goal: 'Prove projects', phases: [{ name: 'One', jobs: [{ id: 'D1', request: 'Do one', repo: 'r1', doneWhen: 'x' }, { id: 'D2', request: 'Do two', repo: 'r2', doneWhen: 'x' }] }] }),
    );
    writeFileSync(join(dir, 'repos.json'), JSON.stringify({ 'C:/r/r1': { name: 'r1', apiToken: SECRET }, 'C:/r/r2': { name: 'r2' } }));
    // A job whose request holds a secret and an email: neither may come back from any tool.
    store.saveJob(createJob({ id: 'job-1', request: `Fix the export. Token ${SECRET}, ask jo.bloggs@example.com`, kind: 'build', repoPath: 'C:/r/r1', baseBranch: 'main' }, AT));
    pressed = [];
    ran = [];
    runner = {
      dispatch: recorder('dispatch'),
      answerApproval: recorder('answerApproval'),
      mergeNow: async (...args: unknown[]) => (pressed.push({ call: 'mergeNow', args }), null),
      mergeWhenReady: recorder('mergeWhenReady'),
      markMerged: recorder('markMerged'),
      restartNow: recorder('restartNow'),
      sendMessage: recorder('sendMessage'),
      activity: () => ({}),
    } as unknown as Runner;
    projects = new Projects({
      dataDir: dir,
      store,
      add: async (input) => {
        const job = createJob({ ...input, baseBranch: 'main' }, AT);
        store.saveJob(job);
        return job;
      },
      repos: () => [
        { name: 'r1', path: 'C:/r/r1' },
        { name: 'r2', path: 'C:/r/r2' },
      ],
      newId: () => 'job-new',
      now: () => new Date(AT),
    });
    const command = control(runner, store, () => pressed.push({ call: 'quit', args: [] }), undefined, projects, undefined, undefined, undefined, {
      dataDir: dir,
      exec: async () => ({ code: 0, stdout: '', stderr: '' }),
      addRepo: async (source, kind) => (pressed.push({ call: 'addRepo', args: [source, kind] }), 'Added new (C:/r/new) as a personal repo.'),
    });
    const route = controlRoute(TOKEN, async (line, say, from, tier) => (ran.push(line), command(line, say, from, tier)));
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (d: Buffer) => (body += d.toString()));
      req.on('end', () => route(req, res, body) || res.writeHead(404).end());
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    writeFileSync(join(dir, 'control.json'), JSON.stringify({ port: (server.address() as AddressInfo).port, token: TOKEN, pid: process.pid }));
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const state = (): string =>
    JSON.stringify({ jobs: store.allJobs(), keep: store.keepGoing(NAME), skips: store.dismissals(), queue: store.queuedStarts(), p: readFileSync(join(dir, 'projects', 'p.json'), 'utf8'), r: readFileSync(join(dir, 'repos.json'), 'utf8') });

  it('every tool call reaches the endpoint, as the MCP server and with its tier', async () => {
    const call = controlCall(dir, {});
    for (const t of TOOLS) {
      const before = ran.length;
      const r = await callTool(t.name, SAMPLE[t.name], call, {});
      expect(r.text, t.name).not.toBe(NOT_RUNNING);
      expect(ran.length, t.name).toBe(before + 1);
    }
  });

  it('the read tools change nothing and press nothing', async () => {
    const call = controlCall(dir, {});
    const before = state();
    for (const t of reads) {
      const r = await callTool(t.name, SAMPLE[t.name], call, {});
      expect(r.isError, `${t.name}: ${r.text}`).toBe(false);
    }
    expect(pressed).toEqual([]);
    expect(state()).toBe(before);
  });

  it('a read tier can never reach a pressing verb: the endpoint refuses it, even sent by hand', async () => {
    const call = controlCall(dir, {});
    for (const line of ['approve ap-1', 'plan-ok job-1', 'merge job-1', 'restart-now job-1', `keep-going ${NAME} on`, `start ${NAME} D2`, 'quit']) {
      expect(await call(line, 'read'), line).toMatch(/^refused/);
    }
    expect(pressed).toEqual([]);
  });

  it('refuses from the MCP server what only the laptop may do (cancel, clear, new job, quit)', async () => {
    const call = controlCall(dir, {});
    for (const line of ['cancel job-1', 'clear job-1', 'new r1 do a thing', 'quit', 'hold job-1 build']) {
      expect(await call(line, 'act'), line).toMatch(/^refused: .*not allowed from the MCP server/);
    }
    expect(pressed).toEqual([]);
    expect(store.allJobs()).toHaveLength(1);
  });

  it('the act tools press the same events as the window', async () => {
    const call = controlCall(dir, {});
    const window: { call: string; args: unknown[] }[] = [];
    const winRunner = {
      dispatch: (...args: unknown[]) => (window.push({ call: 'dispatch', args }), null),
      answerApproval: (...args: unknown[]) => (window.push({ call: 'answerApproval', args }), null),
      mergeNow: async (...args: unknown[]) => (window.push({ call: 'mergeNow', args }), null),
      mergeWhenReady: async () => null,
      markMerged: async () => null,
      restartNow: (...args: unknown[]) => (window.push({ call: 'restartNow', args }), null),
    } as unknown as Runner;
    const win = windowActions({ runner: winRunner, projects: { setKeepGoing: () => null, start: async () => null, add: () => null, views: () => ({ projects: [], errors: [] }) } });
    const pairs: [string, () => unknown][] = [
      ['act_answer_question', () => win.answer('job-1', { type: 'QuestionAnswered', answer: 'Use the second one.\nThen stop.' })],
      ['act_approve_plan', () => win.answer('job-1', { type: 'PlanApproved' })],
      ['act_send_plan_back', () => win.answer('job-1', { type: 'PlanRejected', feedback: 'Smaller, please' })],
      ['act_approve_prompt', () => win.approve('ap-1', true)],
      ['act_deny_prompt', () => win.approve('ap-1', false)],
      ['act_open_pr', () => win.answer('job-1', { type: 'OpenPrApproved' })],
      ['act_findings_decision', () => win.answer('job-1', { type: 'FindingsDecision', choice: 'open-pr-anyway' })],
      ['act_merge', () => win.answer('job-1', { type: 'MergePr' })],
      ['act_deploy', () => win.answer('job-1', { type: 'DeployAnswered', choice: 'yes' })],
      ['act_size_decision', () => win.answer('job-1', { type: 'SizeCarryOn', by: 'ignored' })],
      ['act_restart_now', () => win.restartNow('job-1')],
    ];
    for (const [tool, click] of pairs) {
      pressed = [];
      window.length = 0;
      await callTool(tool, SAMPLE[tool], call, {});
      await click();
      expect(pressed, tool).toEqual(window);
      expect(pressed.length, tool).toBe(1);
    }
  });

  it("act_start_item is the window's Start: Projects.startRequest adds the job linked to its item", async () => {
    const call = controlCall(dir, {});
    expect((await callTool('act_start_item', SAMPLE.act_start_item, call, {})).text).toBe(`started D2 of ${NAME}: its job is added and runs on its own`);
    expect(store.getJob('job-new')).toMatchObject({ repoPath: 'C:/r/r2', project: { project: NAME, plannedId: 'D2' } });
  });

  it("a call from a job's own session is refused for every tool, by the server and again by the endpoint, and nothing runs", async () => {
    const env = { [JOB_SESSION_VAR]: 'job-1' };
    const call = controlCall(dir, env);
    const before = state();
    for (const t of TOOLS) {
      // The server refuses before it reads control.json or sends anything.
      expect(await callTool(t.name, SAMPLE[t.name], call, env), t.name).toEqual({ text: JOB_SESSION_REFUSED, isError: true });
      // And the endpoint refuses the same command sent from inside a job's session (ctl there sends the same header).
      const line = t.line(SAMPLE[t.name] ?? {});
      expect(await call(String(line), t.tier), t.name).toBe(JOB_SESSION_REFUSED);
    }
    expect(ran).toEqual([]);
    expect(pressed).toEqual([]);
    expect(state()).toBe(before);
  });

  it('no tool result holds a credential, the control token or personal data', async () => {
    const call = controlCall(dir, {});
    const out: string[] = [];
    for (const t of TOOLS) out.push((await callTool(t.name, SAMPLE[t.name], call, {})).text);
    const all = out.join('\n');
    expect(all).toContain('job-1');
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain('jo.bloggs@example.com');
    expect(all).not.toContain('apiToken');
  });
});
