// The one rule table (who may do what from where): ctl, the MCP server, the chat and the phone all read it.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CTL_VERBS, PHONE_VERBS, RULES, type RuleId, allowed, phoneAllows, refusalOf, ruleOfCommand } from '../../src/core/reach.js';

const ids = Object.keys(RULES) as RuleId[];

describe('the rule table', () => {
  it("keeps N2's phone rules exactly: answer a prompt, a question or a plan, merge, start a planned job, add a job, keep going", () => {
    expect(ids.filter((id) => allowed('phone', id)).sort()).toEqual(
      ['add-item', 'answer-question', 'approve-plan', 'approve-prompt', 'deny-prompt', 'keep-going', 'merge', 'send-plan-back', 'start-item'].sort(),
    );
    // Never from the phone: a new job, Restart now, and deleting (cancel, clear).
    for (const id of ['new-job', 'restart-now', 'cancel', 'clear'] as const) expect(allowed('phone', id)).toBe(false);
    // ...and the same rows are a different answer for Nick's own machine.
    for (const id of ['restart-now', 'start-item'] as const) expect(allowed('mcp', id)).toBe(true);
  });

  it('the phone reads its verbs from the table, never a list of its own', () => {
    expect(phoneAllows('wait', 'approve')).toBe(true);
    expect(phoneAllows('project', 'start')).toBe(true);
    expect(phoneAllows('job', 'restart-now')).toBe(false);
    expect(phoneAllows('job', 'cancel')).toBe(false);
    expect(phoneAllows('nothing', 'merge')).toBe(false);
    expect(phoneAllows('wait', 'constructor')).toBe(false);
    for (const [target, verbs] of Object.entries(PHONE_VERBS)) for (const verb of Object.keys(verbs)) expect(phoneAllows(target, verb)).toBe(true);
    const phone = readFileSync('src/app/phone.ts', 'utf8');
    expect(phone).toContain("phoneAllows('wait', verb)");
    expect(phone).toContain("phoneAllows('job', verb)");
    expect(phone).toContain("phoneAllows('project', verb)");
    expect(phone).not.toContain('ALL_WAIT_VERBS');
  });

  it('the chat only ever reads', () => {
    for (const id of ids) if (allowed('chat', id)) expect(RULES[id].tier).toBe('read');
  });

  it("SAiM's reads (saim) have exactly the read rows the MCP server has, and no other row", () => {
    const mcpReads = ids.filter((id) => RULES[id].tier === 'read' && allowed('mcp', id));
    expect(mcpReads.length).toBeGreaterThan(10);
    expect(ids.filter((id) => allowed('saim', id)).sort()).toEqual(mcpReads.sort());
    for (const id of ids.filter((i) => RULES[i].tier !== 'read')) expect(allowed('saim', id), id).toBe(false);
    for (const id of ids.filter((i) => RULES[i].from.length === 1)) expect(allowed('saim', id), id).toBe(false);
    expect(refusalOf('saim', ruleOfCommand('merge', ['job-1']), 'merge', 'read')).toContain("not allowed from SAiM's reads");
    expect(refusalOf('saim', ruleOfCommand('jobs', []), 'jobs', 'read')).toBeNull();
    expect(refusalOf('saim', null, 'nonsense', 'read')).toContain("isn't a command");
    // The HTTP control endpoint never takes the word saim: it is in-process only (an unknown source counts as the chat).
    expect(readFileSync('src/control.ts', 'utf8')).not.toContain("'saim'");
  });

  it('every ctl verb has a row, and ctl and the MCP server both go through it (control.ts and mcp.ts read the table)', () => {
    const control = readFileSync('src/control.ts', 'utf8');
    // control.ts's `case` labels, less answersOf's wait kinds (not verbs) and the three whose row depends on the next word.
    const notVerbs = ['approval', 'question', 'approve-plan', 'open-pr', 'findings-remain', 'size-limit', 'deploy', 'upnext', 'upgrade'];
    const verbs = [...control.matchAll(/^\s+case '([a-z-]+)':/gm)].map((m) => m[1] as string).filter((c) => !notVerbs.includes(c));
    expect(verbs.length).toBeGreaterThan(40);
    for (const verb of verbs) expect(CTL_VERBS[verb], `ctl verb ${verb} has no row`).toBeDefined();
    for (const verb of ['deploy', 'upnext', 'upgrade']) expect(ruleOfCommand(verb, [])).not.toBeNull();
    expect(control).toContain('refusalOf(from, ruleOfCommand(');
    expect(readFileSync('src/mcp.ts', 'utf8')).toContain("[FROM_HEADER]: 'mcp'");
  });

  it('refuses from the MCP server what only ctl may do, and an unknown verb', () => {
    expect(refusalOf('mcp', ruleOfCommand('quit', []), 'quit')).toContain('not allowed from the MCP server');
    expect(refusalOf('mcp', ruleOfCommand('cancel', ['job-a']), 'cancel')).toContain('not allowed');
    expect(refusalOf('mcp', ruleOfCommand('deploy', ['neuro', 'abc1234']), 'deploy')).toContain('not allowed');
    expect(refusalOf('mcp', ruleOfCommand('deploy', ['job-a', 'yes']), 'deploy')).toBeNull();
    expect(refusalOf('mcp', null, 'nonsense')).toContain("isn't a command");
    expect(refusalOf('laptop', null, 'nonsense')).toBeNull();
    expect(refusalOf('laptop', ruleOfCommand('quit', []), 'quit')).toBeNull();
  });

  it('a caller that says it reads can never reach a plan or act verb', () => {
    expect(refusalOf('mcp', ruleOfCommand('approve', ['a1']), 'approve', 'read')).toContain('is an act command, not a read one');
    expect(refusalOf('mcp', ruleOfCommand('skip', ['P', 'D1']), 'skip', 'read')).toContain('not a read one');
    expect(refusalOf('mcp', ruleOfCommand('jobs', []), 'jobs', 'read')).toBeNull();
  });
});
