// The ARIADNE MCP server's process (src/mcp.ts has the logic): started on demand by Claude Code over stdio, from
// dist/app/mcp.mjs (npm run app:build makes it). `--data <dir>` as ctl takes it; the default is ARIADNE's own data folder.
// It writes JSON-RPC to stdout and nothing else; it keeps nothing between calls.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { controlCall, handleMessage } from './mcp.js';

const args = process.argv.slice(2);
const at = args.indexOf('--data');
const dataDir = at >= 0 && args[at + 1] ? args[at + 1]! : join(process.env.LOCALAPPDATA ?? join(homedir(), '.local', 'share'), 'work-loop');

let version = '0.0.0';
try {
  version = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;
} catch {
  // Run from elsewhere than dist/app: the version is only for the handshake.
}

const call = controlCall(dataDir);
createInterface({ input: process.stdin }).on('line', (text) => {
  if (!text.trim()) return;
  let msg: unknown;
  try {
    msg = JSON.parse(text);
  } catch {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`);
    return;
  }
  void handleMessage(msg as Parameters<typeof handleMessage>[0], call, version).then((reply) => {
    if (reply !== null) process.stdout.write(`${JSON.stringify(reply)}\n`);
  });
});
