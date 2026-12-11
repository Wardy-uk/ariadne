// Sends one command to a running dev host: npm run ctl -- [--data <dir>] <command...>

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
let dataDir = join(process.env.LOCALAPPDATA ?? join(homedir(), '.local', 'share'), 'work-loop');
if (args[0] === '--data') {
  dataDir = args[1] ?? dataDir;
  args.splice(0, 2);
}
const { port, token } = JSON.parse(readFileSync(join(dataDir, 'control.json'), 'utf8')) as { port: number; token: string };
const res = await fetch(`http://127.0.0.1:${port}/control`, {
  method: 'POST',
  headers: { 'x-work-loop-token': token },
  body: args.join(' '),
});
console.log(await res.text());
