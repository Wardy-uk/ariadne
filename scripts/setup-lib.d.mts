// Types for setup-lib.mjs, so the TypeScript tests can import it (tsconfig has no allowJs).

export const NODE_DOWNLOAD: string;
export const GIT_DOWNLOAD: string;
export const GIT_NEEDED: string;
export function versionParts(text: string | null | undefined): [number, number, number] | null;
export function requiredNode(engines: string | undefined): { parts: [number, number, number]; text: string };
export function checkNode(found: string | null, required: { parts: [number, number, number]; text: string }): string | null;
export function parseGitVersion(output: string | null | undefined): string | null;
export function checkGit(found: string | null): string | null;

export interface SetupFs {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: 'utf8'): string;
}
export function electronFilesProblem(dir: string, fs: SetupFs): string | null;

export interface Launch {
  file: string;
  args: string[];
  cwd: string;
}
export function launchOf(checkout: string, platform?: NodeJS.Platform): Launch;
export function shortcutPath(appData: string): string;
export const SHORTCUT_SCRIPT: string;
export function shortcutEnv(
  checkout: string,
  appData: string,
): { ARIADNE_LNK: string; ARIADNE_TARGET: string; ARIADNE_ARGS: string; ARIADNE_CWD: string; ARIADNE_ICON: string; ARIADNE_APP_ID: string };

export interface SetupTools {
  say(line: string): void;
  nodeVersion: string | null;
  gitVersion: string | null;
  engines: string | undefined;
  npm(args: string[]): Promise<number>;
  node(args: string[]): Promise<number>;
  electronDir: string;
  fs: SetupFs;
  platform: NodeJS.Platform;
  makeShortcut(): Promise<string | null>;
  /** The checkout, for the MCP server's offer; none, no offer. */
  checkout?: string;
  /** The node that runs the MCP server (the Node running setup). Default `node`. */
  nodePath?: string;
  /** Asks a yes/no question; only at an interactive terminal. */
  ask?(question: string): Promise<boolean>;
  /** Runs claude with these arguments; resolves to its exit code. */
  claude?(args: string[]): Promise<number>;
}
export function runSetup(tools: SetupTools): Promise<number>;
export const MCP_NAME: string;
export function mcpAddArgs(checkout: string, node: string, platform?: NodeJS.Platform): string[];
export function mcpAddLine(checkout: string, node: string, platform?: NodeJS.Platform): string;
