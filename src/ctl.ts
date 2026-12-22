// Sends one command to a running dev host or app: npm run ctl -- [--data <dir>] <command...>
// The answer is printed as it arrives (a deploy prints a line per step as each ends), with no time limit: a deploy
// can take well over five minutes.

import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { JOB_SESSION_HEADER, JOB_SESSION_VAR } from './core/reach.js';

const args = process.argv.slice(2);
let dataDir = join(process.env.LOCALAPPDATA ?? join(homedir(), '.local', 'share'), 'work-loop');
if (args[0] === '--data') {
  dataDir = args[1] ?? dataDir;
  args.splice(0, 2);
}
const { port, token } = JSON.parse(readFileSync(join(dataDir, 'control.json'), 'utf8')) as { port: number; token: string };
const body = Buffer.from(args.join(' '), 'utf8');
// Inside a session ARIADNE runs, say so: the endpoint refuses every call from a job's own session.
const jobSession = process.env[JOB_SESSION_VAR];
const headers = { 'x-work-loop-token': token, 'content-length': body.length, ...(jobSession ? { [JOB_SESSION_HEADER]: jobSession } : {}) };

await new Promise<void>((resolve, reject) => {
  const req = request(
    { host: '127.0.0.1', port, path: '/control', method: 'POST', headers },
    (res) => {
      let last = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        process.stdout.write(chunk);
        if (chunk) last = chunk;
      });
      res.on('end', () => {
        if (!last.endsWith('\n')) process.stdout.write('\n');
        if (res.statusCode !== 200) process.exitCode = 1;
        resolve();
      });
      res.on('error', reject);
    },
  );
  req.on('error', reject);
  req.end(body);
});
