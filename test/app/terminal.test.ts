import { describe, expect, it } from 'vitest';
import { repoTabArgs, resumeTabArgs, trustTabArgs } from '../../src/app/terminal.js';

describe('opening a session in Windows Terminal', () => {
  it("puts the tab's options after new-tab, then runs the app's own claude on the session", () => {
    const claude = { file: 'C:/Programs/Claude Code/claude.exe', args: [], version: '2.1.332' };
    const place = { folder: 'C:/data/work/jobs/nd-1-abc', sessionId: 'S1' };
    // Options before new-tab are wt's own: given there, wt takes "new-tab ..." as the command line to run.
    expect(resumeTabArgs(claude, place, 'ND-1')).toEqual([
      '-w', '0', 'new-tab', '--title', 'ND-1', '-d', 'C:/data/work/jobs/nd-1-abc', 'C:/Programs/Claude Code/claude.exe', '--resume', 'S1',
    ]);
  });

  it("resumes on the model and effort the session last ran with, not the laptop's own", () => {
    const claude = { file: 'claude.exe', args: [], version: '2.1.341' };
    const place = { folder: 'C:/w', sessionId: 'S1', model: { model: 'sonnet', effort: 'high' as const } };
    expect(resumeTabArgs(claude, place, 'ND-1').slice(-6)).toEqual(['--resume', 'S1', '--model', 'sonnet', '--effort', 'high']);
  });
});

describe("saving git's login in a terminal in the repo", () => {
  it("opens a plain tab in the folder: wt's own options first, then new-tab with the title and folder, and no command", () => {
    expect(repoTabArgs('C:/data/work/repos/leads', 'Git login · leads')).toEqual(['-w', '0', 'new-tab', '--title', 'Git login · leads', '-d', 'C:/data/work/repos/leads']);
    // Options before new-tab are wt's own; the tab's come after it.
    const args = repoTabArgs('C:/r', 'x');
    expect(args.indexOf('new-tab')).toBeLessThan(args.indexOf('--title'));
    expect(args.indexOf('new-tab')).toBeLessThan(args.indexOf('-d'));
    expect(args.indexOf('-w')).toBeLessThan(args.indexOf('new-tab'));
  });
});

describe('trusting a new clone', () => {
  it("opens a tab in the clone running the app's own claude, which asks for trust", () => {
    const claude = { file: 'C:/Programs/Claude Code/claude.exe', args: [], version: '2.1.332' };
    expect(trustTabArgs(claude, 'C:/data/work/repos/site', 'Trust site')).toEqual([
      '-w', '0', 'new-tab', '--title', 'Trust site', '-d', 'C:/data/work/repos/site', 'C:/Programs/Claude Code/claude.exe',
    ]);
  });
});
