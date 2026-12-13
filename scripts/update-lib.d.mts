// Types for update-lib.mjs, so the TypeScript tests can import it (tsconfig has no allowJs).

export const QUIT_WAIT_MS: number;
export function changedFiles(porcelain: string | null | undefined): string[];

export type Running =
  | { state: 'not-running' }
  | { state: 'running'; pid?: number; port: number }
  | { state: 'error'; why: string };

export interface ControlTools {
  readFile(path: string): string;
  alive(pid: number): boolean;
  post(port: number, token: string, body: string): Promise<number>;
}
export function controlOf(dataDir: string, tools: ControlTools): Promise<Running>;

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}
export interface UpdateTools {
  say(line: string): void;
  git(args: string[]): Promise<GitResult>;
  control(): Promise<Running>;
  waitGone(running: Extract<Running, { state: 'running' }>): Promise<boolean>;
  setup(): Promise<number>;
  start(): void | Promise<void>;
}
export function runUpdate(tools: UpdateTools): Promise<number>;
