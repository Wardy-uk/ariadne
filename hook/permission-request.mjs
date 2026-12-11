// Claude Code PermissionRequest hook for work-loop steps. It posts the prompt to the app and waits for Nick's
// answer. Usage (from the step's --settings file): node permission-request.mjs <app url>/permission/<job id>
// Uses node:http, not fetch: fetch gives up waiting for headers after 5 minutes, and Nick may take longer.

import { request } from 'node:http';

const url = process.argv[2];

function decide(decision) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }));
}

let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const req = request(url, { method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
    let body = '';
    res.on('data', (d) => (body += d));
    res.on('end', () => {
      try {
        decide(JSON.parse(body));
      } catch {
        decide({ behavior: 'deny', message: 'The work-loop app gave an answer the hook could not read.' });
      }
    });
  });
  req.on('error', () => decide({ behavior: 'deny', message: 'The work-loop app could not be reached, so this was not approved.' }));
  req.end(input);
});
