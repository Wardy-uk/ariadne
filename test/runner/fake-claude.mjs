// A stand-in for `claude` in the runner's tests. It speaks just enough stream-json, keeps sessions so --resume can
// fail like the real one, and runs the PermissionRequest hook from --settings the way Claude Code does.
//
// Environment:
//   FAKE_STATE      a folder for sessions, the run log and the per-step run counts
//   FAKE_SCRIPT     JSON: { "<step>": [ action, ... ] }. The n-th run of a step takes the n-th action (the last repeats).
//                   An action: { permission?: {tool, input} or a list of them, tools?: [{name, input}], sleepMs?,
//                   write?: {path: text}, git?: [[arg, ...], ...] (run in order after the writes, each must succeed),
//                   noDelivery?: true (a build that writes no delivery.md; by default it writes a fully met one),
//                   ask?: text, fail?: text, reply?: text ({prompt} is the message), cost?: number, rateLimit?: info or a
//                   list of them }. `tools` are sent as tool_use
//                   events before the sleep; the chat (no /work-loop: prompt, `--tools` given) is step `chat`; a follow-up on a
//                   Jira draft (prompt starting `ARIADNE follow-up on a Jira draft`) is step `revise`; each `rateLimit` before them, as a rate_limit_event with that rate_limit_info.
//                   Messages from the card that arrive during sleepMs are taken in before the result, and logged.
//   FAKE_VERDICT    the answer to a safety check on a prompt (default "VERDICT: ASK"); each check's prompt goes to verdicts.log
//   FAKE_AUTH       authMethod for `auth status` (default claude.ai); FAKE_STATE/auth, when there, wins: `signed-out`
//                   or an authMethod
//   FAKE_KEY_SOURCE apiKeySource in init (default none)
//   FAKE_NO_PLUGIN  if set, init reports the --plugin-dir plugin as failing to load

import { spawnSync } from '../helpers/proc.mjs';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const argv = process.argv.slice(2);
const out = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);

/** Git Bash, as Claude Code finds it: beside git's cmd\git.exe (never WSL's bash.exe in System32); sh off Windows. */
function gitBash() {
  if (process.platform !== 'win32') return 'sh';
  const found = spawnSync('where.exe', ['git'], { encoding: 'utf8' }).stdout ?? '';
  const cmdGit = found.split(/\r?\n/).find((l) => /\\cmd\\git\.exe$/i.test(l.trim()));
  return cmdGit ? join(dirname(dirname(cmdGit.trim())), 'bin', 'bash.exe') : 'C:/Program Files/Git/bin/bash.exe';
}

if (argv[0] === 'auth' && argv[1] === 'status') {
  // FAKE_STATE/auth, when there, says the sign-in now: `signed-out`, or an authMethod. A test changes it mid-run.
  const authFile = process.env.FAKE_STATE ? join(process.env.FAKE_STATE, 'auth') : null;
  const now = authFile && existsSync(authFile) ? readFileSync(authFile, 'utf8').trim() : null;
  if (now === 'signed-out') out({ loggedIn: false, authMethod: 'none' });
  else out({ loggedIn: true, authMethod: now ?? process.env.FAKE_AUTH ?? 'claude.ai', subscriptionType: 'team' });
  process.exit(0);
}

const arg = (name) => {
  const i = argv.indexOf(name);
  return i === -1 ? null : argv[i + 1];
};

// A safety check on a step's prompt (src/runner/verdict.ts): one JSON result, its text from FAKE_VERDICT. Logged.
if (argv.includes('--no-session-persistence')) {
  appendFileSync(join(process.env.FAKE_STATE, 'verdicts.log'), `${arg('-p')}\n`);
  out({ type: 'result', subtype: 'success', is_error: false, result: process.env.FAKE_VERDICT ?? 'VERDICT: ASK\nWHY: fake',
    // What a real check's result carries: its own tokens and cost (100 in, 20 out, $0.004 unless FAKE_VERDICT_COST says).
    total_cost_usd: Number(process.env.FAKE_VERDICT_COST ?? '0.004'),
    usage: { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } });
  process.exit(0);
}

// --input-format stream-json: the prompt is the first stdin message; later ones are messages from the card. Each is
// replayed when taken in. One sent while the run is busy joins it; one sent after the result starts a new turn.
const inbox = [];
let stdinEnded = false;
let wake = () => {};
createInterface({ input: process.stdin })
  .on('line', (line) => {
    inbox.push(JSON.parse(line).message.content);
    wake();
  })
  .on('close', () => {
    stdinEnded = true;
    wake();
  });
const nextMessage = async () => {
  while (inbox.length === 0 && !stdinEnded) await new Promise((r) => (wake = r));
  return inbox.shift() ?? null;
};
const replay = (text) => out({ type: 'user', isReplay: true, message: { role: 'user', content: text } });
const prompt = await nextMessage();
const resumeId = arg('--resume');
const sessionId = resumeId ?? arg('--session-id');
const state = process.env.FAKE_STATE;
const sessionFile = join(state, 'sessions', sessionId);
// A follow-up on a Jira draft (src/core/revise.ts's REVISE_MARK) is step `revise`, ahead of the chat rule: it has `--tools` too.
const step = /^\/work-loop:(\S+)/.exec(prompt)?.[1] ?? (prompt.startsWith('ARIADNE follow-up on a Jira draft') ? 'revise' : argv.includes('--tools') ? 'chat' : undefined);
const pluginDir = arg('--plugin-dir');
const log = (entry) => appendFileSync(join(state, 'runs.log'), `${JSON.stringify(entry)}\n`);
const handover = existsSync('.work-loop') ? readdirSync('.work-loop').sort() : [];
// Bring up to date: whether the app had a merge in progress when the session started, and what git said conflicts.
const merging =
  step === 'update'
    ? {
        mergeHead: spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { encoding: 'utf8' }).status === 0,
        unmerged: spawnSync('git', ['diff', '--name-only', '--diff-filter=U'], { encoding: 'utf8' }).stdout.trim().split(/\r?\n/).filter(Boolean),
      }
    : {};
log({ step, sessionId, resume: resumeId !== null, argv, prompt, pluginDir, apiKeyInEnv: 'ANTHROPIC_API_KEY' in process.env, jobSession: process.env.ARIADNE_JOB_SESSION ?? null, runAsNodeInEnv: 'ELECTRON_RUN_AS_NODE' in process.env, cwd: process.cwd(), handover, settings: arg('--settings'), addDir: argv.includes('--add-dir'), model: arg('--model'), effort: arg('--effort'), ...merging });

if (resumeId !== null && !existsSync(sessionFile)) {
  out({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, session_id: sessionId });
  process.stderr.write(`No conversation found with session ID: ${sessionId}\n`);
  process.exit(1);
}

const manifest = pluginDir === null ? null : join(pluginDir, '.claude-plugin', 'plugin.json');
const loads = manifest !== null && existsSync(manifest) && !process.env.FAKE_NO_PLUGIN;
out({
  type: 'system',
  subtype: 'init',
  session_id: sessionId,
  apiKeySource: process.env.FAKE_KEY_SOURCE ?? 'none',
  // As the real one names it: the alias given with --model, resolved (a real run gave claude-sonnet-5-5 for sonnet).
  ...(arg('--model') ? { model: `claude-${arg('--model')}-5-5` } : {}),
  plugins: loads ? [{ name: JSON.parse(readFileSync(manifest, 'utf8')).name, path: resolve(pluginDir), source: 'x@inline' }] : [],
  ...(loads || pluginDir === null ? {} : { plugin_errors: [{ plugin: 'inline[0]', type: 'path-not-found', message: `Path not found: ${pluginDir}` }] }),
});
mkdirSync(dirname(sessionFile), { recursive: true });
writeFileSync(sessionFile, 'session');
replay(prompt);

const countFile = join(state, `count-${step}`);
const n = existsSync(countFile) ? Number(readFileSync(countFile, 'utf8')) : 0;
writeFileSync(countFile, String(n + 1));
const runs = JSON.parse(process.env.FAKE_SCRIPT ?? '{}')[step] ?? [{}];
const action = runs[Math.min(n, runs.length - 1)];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// `permission` may be one prompt or a list, asked one after another.
const permissions = [action.permission ?? []].flat();
for (const [i, permission] of permissions.entries()) {
  const settings = JSON.parse(readFileSync(arg('--settings'), 'utf8'));
  const hook = settings.hooks.PermissionRequest[0].hooks[0];
  const input = { session_id: sessionId, hook_event_name: 'PermissionRequest', tool_name: permission.tool, tool_input: permission.input };
  // `shell: "bash"` runs the command in Git Bash on Windows, as Claude Code does (sh elsewhere); else the default shell.
  const r =
    hook.shell === 'bash'
      ? spawnSync(gitBash(), ['-c', hook.command], { input: JSON.stringify(input), encoding: 'utf8' })
      : spawnSync(hook.command, { shell: true, input: JSON.stringify(input), encoding: 'utf8' });
  if (r.status !== 0) log({ step, hookFailed: r.stderr || String(r.error) });
  const decision = JSON.parse(r.stdout).hookSpecificOutput.decision;
  log({ step, decision });
  // As a real session would carry on thinking after a no; a list goes straight on to its next prompt.
  if (decision.behavior !== 'allow' && i === permissions.length - 1) await sleep(5000);
}
// Usage readings: each `rateLimit` entry is sent as a rate_limit_event line, its `rate_limit_info` as given.
for (const info of [action.rateLimit ?? []].flat()) {
  out({ type: 'rate_limit_event', rate_limit_info: info, uuid: 'u', session_id: sessionId });
  await sleep(10);
}
// Tool calls the step "makes": one assistant event each, as a real session's tool_use, before it sleeps.
for (const tool of action.tools ?? []) {
  out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: tool.name, input: tool.input }] } });
  await sleep(10);
}
if (action.sleepMs) await sleep(action.sleepMs);
for (const [path, text] of Object.entries(action.write ?? {})) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
// The build skill ends with the Done-when report (`.work-loop/delivery.md`): the stand-in writes a fully met one unless the script
// writes its own, or says `noDelivery` (a build that ends without it is held).
if (step === 'build' && !action.noDelivery && !existsSync('.work-loop/delivery.md') && !Object.keys(action.write ?? {}).some((p) => p.endsWith('delivery.md'))) {
  mkdirSync('.work-loop', { recursive: true });
  writeFileSync('.work-loop/delivery.md', '1. The change is made | met | the build\'s own change\nStopped at: none\n');
}
for (const args of action.git ?? []) {
  const r = spawnSync('git', args, { encoding: 'utf8' });
  if (r.status !== 0) {
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: `git ${args.join(' ')}: ${r.stderr}`, num_turns: 1 });
    process.exit(1);
  }
}
if (action.ask) {
  mkdirSync('.work-loop', { recursive: true });
  writeFileSync('.work-loop/question.md', action.ask);
}
if (action.fail) {
  out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: action.fail, num_turns: 1 });
  process.exit(1);
}
const takeIn = (text) => {
  replay(text);
  log({ step, message: text });
};
while (inbox.length > 0) takeIn(inbox.shift());
const success = { type: 'result', subtype: 'success', is_error: false, result: action.reply === undefined ? 'done' : action.reply.replaceAll('{prompt}', prompt), num_turns: 1, duration_ms: 5, total_cost_usd: action.cost ?? 0.01,
  // What a real result event carries (docs/claude-cli.md, "Cost telemetry"): the run tokens, and the usage by model.
  usage: { input_tokens: 3, output_tokens: 4, cache_creation_input_tokens: 5, cache_read_input_tokens: 6 },
  modelUsage: { "fake-model": { inputTokens: 3, outputTokens: 4, cacheCreationInputTokens: 5, cacheReadInputTokens: 6, costUSD: action.cost ?? 0.01 } } };
out(success);
for (let m = await nextMessage(); m !== null; m = await nextMessage()) {
  takeIn(m);
  out(success);
}
