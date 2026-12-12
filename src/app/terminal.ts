// Carrying a step's session on by hand: a Windows Terminal tab in the step's folder, running the claude the app runs
// its steps with, resumed on the session. VS Code's Claude Code panel won't open a session made with -p, and another
// install of claude may open it blank (docs/claude-cli.md, "Carrying a session on by hand").

import type { ClaudeCommand } from '../runner/claude.js';
import type { SessionPlace } from '../runner/runner.js';

/**
 * wt.exe's arguments. wt takes its own options before the subcommand and the tab's after it: `-w 0` (the most recent
 * window, or a new one), then `new-tab` with its title and folder, then the command line the tab runs. The path goes
 * in whole, as an argument, never through a shell.
 */
export function resumeTabArgs(claude: ClaudeCommand, place: SessionPlace, title: string): string[] {
  return ['-w', '0', 'new-tab', '--title', title, '-d', place.folder, claude.file, ...claude.args, '--resume', place.sessionId];
}
