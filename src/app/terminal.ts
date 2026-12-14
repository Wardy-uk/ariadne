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
  // On the model and effort the session last ran with, so a Sonnet step doesn't reopen on the laptop's own model.
  const model = place.model ? ['--model', place.model.model, '--effort', place.model.effort] : [];
  return ['-w', '0', 'new-tab', '--title', title, '-d', place.folder, claude.file, ...claude.args, '--resume', place.sessionId, ...model];
}

/**
 * A plain shell tab in a repo's folder, for the steps that save git's login to its remote: wt's own options, then
 * `new-tab` with its title and folder, and no command, so the tab opens wt's default shell where git can ask.
 */
export function repoTabArgs(folder: string, title: string): string[] {
  return ['-w', '0', 'new-tab', '--title', title, '-d', folder];
}

/**
 * A new clone needs Claude Code's folder trust once, and only Nick may give it: a tab in the clone running the app's
 * claude, which asks. The app never writes ~/.claude.json itself (docs/claude-cli.md, "Folder trust").
 */
export function trustTabArgs(claude: ClaudeCommand, folder: string, title: string): string[] {
  return ['-w', '0', 'new-tab', '--title', title, '-d', folder, claude.file, ...claude.args];
}
