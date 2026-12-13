// The tools ARIADNE runs as the engineer, each under its own sign-in: claude (every step), gh (PRs) and twg (Jira).
// git has no sign-in of its own here. Pure: what a job held on a lapsed sign-in says, and nothing else.

/** The tools with a sign-in a job can be held on. */
export type SignInTool = 'claude' | 'gh' | 'twg';

/** Every tool the Setup screen has a row for. */
export type ToolName = SignInTool | 'git';

export const SIGN_IN_TOOLS: readonly SignInTool[] = ['claude', 'gh', 'twg'];
export const TOOLS: readonly ToolName[] = ['claude', 'git', 'gh', 'twg'];

/**
 * Why a job is held: a step or a Jira call failed, and the tool, asked, said it is signed out (or isn't installed at
 * all: `missing`). The job carries on by itself once the tool says it is signed in again.
 */
export interface SignInHold {
  tool: SignInTool;
  missing: boolean;
}

export function isSignInTool(text: unknown): text is SignInTool {
  return text === 'claude' || text === 'gh' || text === 'twg';
}

/** "twg is signed out: sign in again", or "claude isn't installed: install it". */
export function signInLine(hold: SignInHold): string {
  return hold.missing ? `${hold.tool} isn't installed: install it` : `${hold.tool} is signed out: sign in again`;
}
