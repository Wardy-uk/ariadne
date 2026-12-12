import { describe, expect, it } from 'vitest';
import { resumeTabArgs } from '../../src/app/terminal.js';

describe('opening a session in Windows Terminal', () => {
  it("puts the tab's options after new-tab, then runs the app's own claude on the session", () => {
    const claude = { file: 'C:/Programs/Claude Code/claude.exe', args: [], version: '2.1.332' };
    const place = { folder: 'C:/data/work/jobs/nd-1-abc', sessionId: 'S1' };
    // Options before new-tab are wt's own: given there, wt takes "new-tab ..." as the command line to run.
    expect(resumeTabArgs(claude, place, 'ND-1')).toEqual([
      '-w', '0', 'new-tab', '--title', 'ND-1', '-d', 'C:/data/work/jobs/nd-1-abc', 'C:/Programs/Claude Code/claude.exe', '--resume', 'S1',
    ]);
  });
});
