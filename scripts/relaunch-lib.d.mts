// Types for relaunch-lib.mjs, so the TypeScript tests can import it (tsconfig has no allowJs).

import type { ChildProcess, SpawnOptions } from 'node:child_process';

export const OLD_APP_WAIT_MS: number;
export const POLL_MS: number;
export const SETTLE_MS: number;
export const DRAIN_MS: number;
export function appCommand(platform: NodeJS.Platform): { file: string; args: string[] };
export function appSpawnOptions(checkout: string): SpawnOptions;

export interface RelaunchTools {
  spawn(file: string, args: string[], options: SpawnOptions): ChildProcess;
  alive(pid: number): boolean;
  append(text: string): void;
  now(): number;
  sleep(ms: number): Promise<void>;
  platform: NodeJS.Platform;
  /** This relauncher's own pid, for its start line. */
  pid?: number;
}
export function runRelaunch(argv: string[], tools: RelaunchTools): Promise<number>;
