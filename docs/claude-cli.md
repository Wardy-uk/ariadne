# How the app runs `claude` headless

Facts the session runner is built on. Each is either from the docs (with the page) or **tested**
(probed against Claude Code 2.1.332 on Windows, 11 Dec 2026). Re-check when Claude Code updates.

## Signing in: Nick's subscription, never a key

- `claude auth status` prints JSON. **Tested:** `authMethod: "claude.ai"`, `subscriptionType: "team"`. The app checks
  `authMethod === "claude.ai"` before it runs any step, and refuses to run otherwise.
- **Tested:** the init event of every run has `apiKeySource: "none"` when it runs on the login. The runner records it
  per step, as proof.
- In `-p`, a key always wins over the login (docs: authentication). The child process's environment must not carry
  `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` or any `CLAUDE_CODE_USE_*`. Never `--bare`.
- `claude` is the native `claude.exe` (WinGet). Spawn it with an argument array and no shell.

## A step's run

```
claude -p <prompt> --output-format stream-json --verbose --session-id <uuid> ...
claude -p <prompt> --output-format stream-json --verbose --resume <uuid> ...
```

- `--session-id <uuid>` chooses the id up front (**tested**: init's `session_id` echoes it), so the app knows a step's
  session before it starts. `--resume <id>` keeps the same id (docs: cli-reference); `--fork-session` would change it.
- **Tested** event types: `system`/`init`, `assistant`, `rate_limit_event`, `result`.
- **Tested** (2.1.341, 12 Dec 2026; the line is `test/runner/fixtures/rate-limit-event.jsonl`, ids blanked): every
  run sends a `rate_limit_event` early in its stream. Its usage windows sit at `rate_limit_info.unifiedWindows`, keyed
  `five_hour` (the session limit) and `seven_day` (the week), each `{ utilization, resetsAt, status,
  surpassedThreshold? }`, `utilization` 0 to 1 and `resetsAt` in Unix seconds. `rate_limit_info` also has top-level
  `status`, `resetsAt`, `rateLimitType`, `utilization` (the window nearest its limit), and overage fields. The app reads
  only each window's `utilization` and `resetsAt` (`parseEvent`), takes any other key under `unifiedWindows` the same
  way, and ignores everything else. The banner's usage comes only from steps' own streams: no call is made to read it.
- **Tested** `result` fields used: `subtype` (`success`, or `error_*`), `is_error`, `result` (final text),
  `num_turns`, `duration_ms`, `usage`, `total_cost_usd`, `permission_denials`, `terminal_reason`.
  `total_cost_usd` is a list-price estimate, not billing (docs: cost tracking): on a seat it is an API-equivalent
  figure. The token and per-model fields are under "Cost telemetry" below.
- **Tested:** `--resume <id>` for a session that was never written exits 1 with no init event, a `result` of
  `error_during_execution`, and stderr `No conversation found with session ID: <id>`. The runner then starts the
  step as a new session under the same id (`--session-id`). This happens when the app stops between choosing the id
  and the session's first write.
- `--permission-mode` choices in 2.1.332 (`claude --help`): `acceptEdits`, `auto`, `bypassPermissions`, `manual`,
  `dontAsk`, `plan`. Steps run `acceptEdits`: edits in the worktree go ahead, and anything else asks.
- A `claude` child is not ended when the app dies. On start, the runner kills the process it recorded for any run
  left unfinished, but only if that pid is still running `claude`, before it resumes the session.

## Model and effort

- `claude --help` (2.1.341, 13 Dec 2026): `--model <model>` takes an alias (`fable`, `opus`, `sonnet`) or a full
  name; `--effort <level>` takes `low`, `medium`, `high`, `xhigh` or `max`. Every step's run passes both
  (`stepArgs`), chosen by `modelFor` from `<data>/models.json` (Options), the job's `hard` and its Retry on Opus.
- **Tested:** with `~/.claude/settings.json` saying `opus[1m]` at High, `--model sonnet --effort medium` started on
  `claude-sonnet-5-5` (init's `model`). The flags beat the settings. Effort is not reported anywhere in the stream,
  so the run record keeps the effort passed, and init's model as `model_used`.
- **Tested:** a model claude refuses (`--model sonet`) exits 1 with `[claude-code:unrecognized_model]` on stderr and a
  `result` with `is_error: true`, `api_error_status: 404` and "There's an issue with the selected model (sonet)".
  Options' Save checks each changed model with one tiny run (`modelCheckArgs`: `--setting-sources ""`, `--tools ""`,
  `--effort low`, `--max-budget-usd 0.05`, its own system prompt; about $0.005) and saves nothing if any is refused.
  `error_max_budget_usd` still means the model was accepted. Without `--setting-sources ""` the same check loaded the
  user's setup and cost $0.18.
- **Tested:** `total_cost_usd` on a resumed session is the **session's** total so far, not the run's: a run reporting
  $0.006, resumed, reported $0.011. `num_turns` is the run's own. So a step that resumes another's session (plan on
  understand's, and fix on build's before this change) reported both runs' cost. The app shows a run's own share
  (`ownCostsOf`: its figure less the same session's previous figure), on the job screen and in the header's Today.

## Cost telemetry

- **Tested** (2.1.341, 17 Dec 2026: two tiny runs, `--setting-sources ""`, `--tools ""`, `--effort low`, about $0.005 each;
  the events, ids blanked, are `test/runner/fixtures/result-event.jsonl` and `result-event-resumed.jsonl`): the result
  event's token counts are `usage.input_tokens`, `usage.output_tokens`, `usage.cache_creation_input_tokens` and
  `usage.cache_read_input_tokens`. `modelUsage` is an object keyed by model id (e.g. `claude-sonnet-5-5`), each with
  `inputTokens`, `outputTokens`, `cacheReadInputTokens`, `cacheCreationInputTokens`, `costUSD` (its own cost, list basis;
  `costBasis: "list"`) and other fields the app ignores. A step that uses two models has two keys. `parseEvent` reads
  exactly these names; a missing or non-number field is null, never 0.
- **Tested, resumed session:** top-level `usage` is the **run's own** (the second run reported 2 in, 5 out, 1009 cache
  created, 1369 cache read), but `modelUsage` and `total_cost_usd` are **session totals** (4 in, 10 out, 2175 created, 2543
  read; $0.00906, the first run's $0.00484 plus the second's own $0.00423). So `ownCostsOf` and `ownModelCostsOf`
  (`src/core/cost.ts`) subtract the previous run of the same session from the cost and from each model's cost, and
  tokens from `usage` are never subtracted (a negative share would be wrong). The result event also carries
  `model_usage_since_last_result`; the app does not read it. A run with more than one result event (a message sent into
  a running step) keeps the last one, as before.
- The cost is Claude's own API-price estimate. Nick's sessions run on a claude.ai seat (`api_key_source: none`), so it is
  an API-equivalent figure, not a bill; see `docs/cost-telemetry.md`.

## Context cost per step

- **Tested:** a run that only replied "ok", with Nick's full setup, loaded 658 tools (all plugins, MCP servers and
  claude.ai connectors) and about 62k tokens of context.
- **Tested:** `--strict-mcp-config` drops every MCP server, **claude.ai connectors included**. The same kind of run
  then had 33 tools and about 18k tokens of new context.
- So: code steps run with `--strict-mcp-config`. Only steps that need Jira run without it, to get the Atlassian
  connector.

## Approvals

- **Tested:** a `PermissionRequest` hook fires in `-p` mode, passed with `--settings <file>`. Its stdin JSON has
  `session_id`, `cwd`, `permission_mode`, `hook_event_name`, `tool_name`, `tool_input`, `permission_suggestions`.
  Printing `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}` let the
  tool run. Deny: `"behavior":"deny"` with `message` (docs: hooks).
- **Tested:** a hook may block while Nick decides. A hook that slept 90 s with `timeout: 120` was waited for, and the
  tool then ran. Longer waits weren't tested.
- **Tested:** a hook that overruns its `timeout` gets the tool **denied**: a `system`/`permission_denied` event, the
  tool result "This command requires approval", and the run carries on without it. So the app always answers first:
  the hook's `timeout` is the app's approval wait plus 60 s. When the wait runs out, the app denies, ends the step,
  and shows it as a question. Answering resumes the step, and it asks again.
- The hook uses `node:http`, not `fetch`: `fetch` stops waiting for response headers after 5 minutes.
- With no hook and no prompt tool, `-p` denies anything that needs approval (docs: headless).
- `--permission-prompt-tool`'s input and output aren't documented in a page that could be read, so it is not used.

## The safety check on a prompt

Since 12 Dec 2026 the check runs before any card: a command with no static reason to ask (`src/runner/asking.ts`)
that the check calls SAFE_LOCAL is allowed with no card. The hook's `timeout` is the card's timeout plus the check's
60 s plus a minute, since the hook waits for both.

**Tested** on 2.1.341 (12 Dec 2026), `src/runner/verdict.ts`, with the earlier one-line format (ALLOW/DENY/ASK):
- `claude -p <prompt> --output-format json --model sonnet --tools "" --setting-sources "" --strict-mcp-config
  --no-session-persistence --disable-slash-commands --system-prompt <text>` ran on the login in about 9 s, one turn.
  `--tools ""` leaves it no tools; `--setting-sources ""` loads none of Nick's settings or hooks and cut the context
  by a third; `--no-session-persistence` saves no session. The JSON result's `result` holds the text.
- Given job-c2a323's `git checkout -- vesta/vite.config.js && ... rm -f <backup>` with the worktree's diff, Sonnet and
  Haiku both answered DENY and named the uncommitted dedupe fix it would throw away. Sonnet's sentence was tighter
  and kept to the length asked; about $0.014 a check at list price (Haiku about $0.001).
- The prompt goes as an argument, so it is capped well under Windows' 32k-character command line.

## Permission rules per step

From code.claude.com/docs/en/permissions, then **tested** on 2.1.332:
- Precedence is deny, then ask, then allow; the first match wins. An `ask` rule prompts even if a broader `allow`
  matches. Ask and deny rules apply to every part of a compound command (`&&`, `;`, pipes, `for` bodies).
- `Bash(git diff *)` and `Bash(git diff:*)` are the same trailing wildcard. A bare `Bash` allows every command.
- Absolute paths in rules are `//path`. On Windows, paths are normalised to POSIX first: `C:` is `//c/a`.
- Read deny rules also cover `cat`, `head`, `tail`, `sed` and `tee` in Bash (docs). `permissions.blockReadsOutsideWorkingDirectories`
  makes the file tools refuse paths outside the working directory (2.1.314+).
- **Tested:** with `allow: ["Bash"]` and `ask: ["Bash(git push *)", "Bash(rm *)"]`, `node -e` ran without a prompt;
  `echo hi && git push …`, `rm -f x` and `for f in a b; do rm -f $f.tmp; done` each raised the PermissionRequest hook.
- **Tested:** a reviewer with read-only rules, a deny on the job's worktree and `blockReadsOutsideWorkingDirectories`
  was refused Read, `cat`, `grep -r` and `ls` on that worktree, without a prompt.
- **Tested again (2.1.341, 12 Dec), with Nick's user settings loaded**, including their `Read(//c/Users/NickW/**)`
  allow: a reviewer in `job-probe-review` tried to read `job-probe/.work-loop/brief.md` nine ways: the Read tool;
  Grep and Glob on the job's folder; and in Bash, `cat` and `ls` by relative path, `head -1` by absolute path,
  `grep -r` and `rg` on the folder, and `git -C ../job-probe status`. Every way was refused with no card, by the
  `Read(<job worktree>/**)` deny alone: Claude Code applies a Read deny to the paths in Bash commands, `grep`, `rg`,
  `ls` and `git -C` included. With that deny taken out, the file tools were still refused by
  `blockReadsOutsideWorkingDirectories` (a user Read allow does not lift it), and each Bash read raised a card. So
  the deny is what keeps the reviewer from even asking. `Grep(path)` and `Glob(path)` are not rules (docs: write the
  `Read` rule instead), and the docs call Bash rules on arguments fragile: the deny is not a sandbox.
- `twg` (the Atlassian CLI) writes to Jira as well as reading it, so `Bash(twg *)` is on the never-trust list: a build
  step allows any Bash and would otherwise run a Jira write without a card. Understand and plan instead allow only
  `Bash(twg jira workitem get *)` and `Bash(twg help *)`, and leave `twg *` out of their ask list, since ask beats
  allow. **Tested** (2.1.332, `-p`, no hook): `twg help describe "jira workitem get" 2>&1 | head -3` ran with no
  prompt; `twg jira workitem list 2>&1 | head -3` was refused. Every card the two checked jobs raised was one of
  these reads, or a step deleting `question.md`, which the app already clears.
- **The trunk guard** (`repos.json` `protectTrunk`, `trunkGuard` in `src/runner/permissions.ts`) adds deny rules to
  every step in a protected repo: merging, approving or closing a PR (`gh pr merge`, `gh pr review`, `gh pr close`,
  `gh api` calls on merges, reviews or branch protection), `az repos pr update` / `set-vote`, `az repos policy`,
  `az devops invoke`, `az rest`, `curl`/`wget` on pull-request URLs, MCP tools named for merging, approving, voting,
  bypassing, abandoning or auto-completing (`mcp__*merge*` and so on), and pushes to the trunk in every spelling
  (`git push * main`, `*:main`, `refs/heads/main`, `+main`, each with or without more after it). An unprotected repo
  keeps them on the never-trust list, so they raise a card. The app's own push of the job branch is its own `git`, not
  a step's, so no rule touches it. **Tested** (2.1.341, `-p`, a throwaway repo with a local origin, a hook that logs
  and denies): with the protected settings, `gh pr merge 1` and `git push origin main` were each refused with
  "Permission to use Bash with command … has been denied." and the hook was never called; with the unprotected
  settings, the hook was called for both. Origin's `main` was untouched.

## The method plugin

- `--plugin-dir <path>` loads a plugin for one session; repeatable (docs: cli-reference; `claude --help` on 2.1.332).
- **Tested:** it loads under `-p` with `--strict-mcp-config`. Init's `plugins` lists it as
  `{ name, path, source: "<name>@inline", version }`, next to every plugin Nick has installed. Skills are namespaced
  `<plugin>:<skill>` (init's `skills` and `slash_commands`).
- **Tested:** a prompt that starts `/<plugin>:<skill>` runs the skill: its text and the rest of the prompt both reach
  the model, with no Skill tool call (docs: headless, "start the prompt with `/skill-name`"). The model also calls a
  skill by itself through the Skill tool, with no permission card.
- **Tested:** an unknown `/<plugin>:<skill>` does **not** fail: the session runs as an ordinary one and says the
  skill isn't installed. A `--plugin-dir` that doesn't exist only adds `plugin_errors`
  (`{ plugin: "inline[0]", type: "path-not-found", message, path }`), and the run carries on. So the runner checks
  init's `plugins` for the method, loaded from its own folder, and ends the step if it isn't; and it checks the
  step's `SKILL.md` exists before it starts.
- A reviewer runs with `blockReadsOutsideWorkingDirectories`, so each skill holds the shared rules itself rather
  than pointing at a file in the plugin.

## The chat

The window's chat (`src/core/chat.ts` `chatArgs`, `src/runner/chat.ts`) is one `claude -p` per message with the flags of a
step's run (stream-json in and out, `--replay-user-messages`, `--session-id` on the first turn and `--resume <id>` after,
`--model` and `--effort` from Options' `chat` row) and, instead of a step's permissions:
- `--tools Read,Grep,Glob` and `--allowedTools Read,Grep,Glob`: the only tools it has. `--disallowedTools` also names
  Bash, Edit, Write, NotebookEdit, WebFetch, WebSearch, Task, Agent, PowerShell and AskUserQuestion.
- `--setting-sources ""` (none of the laptop's settings, hooks or allow rules; as Save's check and the safety check do),
  `--strict-mcp-config`, `--disable-slash-commands`, no `--plugin-dir`, and a `--settings` file holding only the same deny
  list and `blockReadsOutsideWorkingDirectories`.
- `--permission-mode dontAsk`: anything not allowed is refused with no prompt (there is no hook to answer one).
- `--append-system-prompt` with the chat's rules, one paragraph. The cwd is `<data>/chat/context/`, the copy of ARIADNE's state.

Checked against `claude --help` on 2.1.341 (16 Dec 2026): `--tools`, `--allowedTools`, `--disallowedTools`,
`--setting-sources`, `--append-system-prompt`, `--disable-slash-commands`, `--session-id` and `--permission-mode` (with
`dontAsk` among its choices) are all listed.

**Tested live** (2.1.341, 16 Dec 2026, `Chat` with the real claude on the login, sonnet, low; about $0.03 for two turns):
asked to run `echo hi` with Bash and make a file with Write, the chat said it has neither tool and made no file; asked to
read `about.txt` it read it (`Read: ./about.txt`), and asked for `C:/Windows/win.ini` it was refused by
`blockReadsOutsideWorkingDirectories`. A second `Chat` over the same data folder (an app restart) resumed the session with
`--resume` and remembered the first message. Init's `apiKeySource` was `none` and `model` `claude-sonnet-5-5`. The rest of
the command line is tested against the fake claude (`test/runner/chat.test.ts`).

## Questions

- `--disallowedTools AskUserQuestion,PowerShell`. A step that needs Nick writes `question.md` and ends; the app resumes the
  session with the answer (the design's pattern; `AskUserQuestion` headless isn't documented).
- **Tested:** on Windows, a builder ran `npm test` through the **PowerShell** tool, which no `Bash(...)` rule matches,
  so it raised a card. The step rules and the never-trust list are written and tested for Bash only, so steps don't
  get the PowerShell tool. A comma-separated `--disallowedTools "AskUserQuestion,PowerShell"` removed both from
  init's `tools` and kept `Bash`.
- Since 22 Dec 2026 the list is `AskUserQuestion,PowerShell,mcp__ariadne__*`: no step gets the ARIADNE MCP server's
  tools (Nick's own session's: `docs/pilot.md`). `mcp__<server>__*` is every tool of a server, per the permissions docs
  (code.claude.com, permissions, MCP rules); `--strict-mcp-config`, on for every step, already loads none of his
  configured servers, so this is a second lock. Each step's environment also has `ARIADNE_JOB_SESSION=<job>`, which ctl
  and the server send on as a header that the control endpoint refuses.

## Talking to a running step (the message box)

**Tested** on 2.1.332, 11 Dec 2026, with `-p --input-format stream-json --output-format stream-json --verbose
--replay-user-messages`:
- Each input is one line on stdin: `{"type":"user","message":{"role":"user","content":"<text>"}}`. The docs give no
  example; this shape worked.
- **With `--input-format stream-json` the prompt on the command line is ignored.** The run waits on stdin and emits
  nothing until the first message. So the step's prompt goes in as the first stdin message.
- **A message sent while a tool is running joins the same turn.** It is replayed (`type: "user"`, `isReplay: true`)
  right after the running tool's result, the model reads it before its next move, and the turn ends with one
  `result` that took it into account.
- A message sent after a `result` starts a new turn in the same process and session: a new `system`/`init`, then
  its own `result`. The process stays alive between turns while stdin is open.
- After stdin closes, the run exits 0 about 2 s later, **unless background work it started is still going**: then it
  waits, and when that work ends it runs one more turn with its own `result`. So a run can emit several `result`
  events; the last one is the step's.
- `--replay-user-messages` echoes every stdin message back once it is taken into a turn, one replay per message.
  **Tested:** a `/<plugin>:<skill>` prompt is replayed once too, but rewritten
  (`<command-message>…</command-message><command-name>…</command-name><command-args>…</command-args>`), so replays
  can't be matched by text. The runner counts sent messages against replays, and closes stdin on a `result` only
  when every message it sent has been replayed. If one hasn't, and no new turn starts within 15 s, it closes stdin
  anyway, so a step never hangs on a count. A message written after the close is refused, and the card says the
  step had just ended.
- Init's `capabilities` lists `interrupt_*` and `msg_lifecycle_v1` protocol features, but the docs only describe them
  through the Agent SDK, which the app doesn't use. Not relied on.

## Carrying a session on by hand

- **Seen in Nick's slice 4 check:** `vscode://anthropic.claude-code/open?session=<id>` opens a blank Claude Code tab
  for a session made with `-p`, even with the folder trusted. The extension won't open `-p` sessions, so the app
  doesn't use the link. The extension's code had been read, but the approach went in before anyone saw it work.
- `claude --resume <id>` in a terminal carries a `-p` session on with its history, but only with the claude the step
  ran with. With three installs on the laptop, an older one that VS Code's terminal found opened the session blank.
  So the app finds claude once at startup (`where.exe claude.exe`: spawning without a shell runs only an `.exe`) and
  keeps its full path and `--version`. Every step, the sign-in check and every resume use that file, and each step
  run records the path and version.
- **Open session in terminal** runs `wt.exe -w 0 new-tab --title <key> -d <step folder> <claude path> --resume <id>`,
  with an argument array and no shell. wt's own options go before `new-tab` and the tab's options after it. Given
  first, `--title` and `-d` are taken as wt's, and the tab tries to run `new-tab -d …` as its command line ("error
  2147942402 … The system cannot find the file specified"). **Tested:** in that order, the tab started in a folder
  with a space in its path and got its arguments whole.
- **Open folder in VS Code** opens the step's folder with `code -n <folder>`, without the session.
- At the PR, the session offered is the builder's: the reviewer's session is left on the job after the review, but
  the code is the builder's. The app offers either only while no step of the job is running, since two processes on
  one session would both write to it.
- `CLAUDE_CODE_CHILD_SESSION` is dropped from every claude the app starts. It is set inside a Claude Code session, and
  a claude started under it may not save its session.

## Folder trust

**Tested** on 2.1.332, interactive in Windows Terminal. Trust is kept in `~/.claude.json` as
`projects[<path>].hasTrustDialogAccepted`. `-p` runs skip the dialog, so it only matters when a session is opened
by hand.
- A plain folder under a trusted folder is trusted: trust passes down from a parent.
- A git repo under a trusted folder still asks. The walk up stops at a git root.
- A worktree of a trusted repo is trusted wherever it is: it takes the main checkout's trust.

So every worktree is already covered by its repo's trust, wherever it lives. A clone is its own git root, so each
new clone asks once, even under one trusted root. The app keeps every worktree under `<data>/work/jobs/` and will clone
into `<data>/work/repos/` (slice 5). To make a clone's trust a one-off, the app should open the clone in a terminal
tab once, the first time it is cloned, so Nick accepts the dialog. Writing `hasTrustDialogAccepted` into
`~/.claude.json` would work too, but every running session writes to that file, so the app could lose an edit or
damage the file. Don't do it.

**Seen in Nick's check (12 Dec):** Open session in terminal resumed a real step's session, with its history.
