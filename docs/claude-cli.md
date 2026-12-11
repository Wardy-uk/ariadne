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
- **Tested** `result` fields used: `subtype` (`success`, or `error_*`), `is_error`, `result` (final text),
  `num_turns`, `duration_ms`, `usage`, `total_cost_usd`, `permission_denials`, `terminal_reason`.
  `total_cost_usd` is a list-price estimate, not billing (docs: cost tracking). Keep it only as a rough measure of
  seat usage.
- **Tested:** `--resume <id>` for a session that was never written exits 1 with no init event, a `result` of
  `error_during_execution`, and stderr `No conversation found with session ID: <id>`. The runner then starts the
  step as a new session under the same id (`--session-id`). This happens when the app stops between choosing the id
  and the session's first write.
- `--permission-mode` choices in 2.1.332 (`claude --help`): `acceptEdits`, `auto`, `bypassPermissions`, `manual`,
  `dontAsk`, `plan`. Steps run `acceptEdits`: edits in the worktree go ahead, and anything else asks.
- A `claude` child is not ended when the app dies. On start, the runner kills the process it recorded for any run
  left unfinished, but only if that pid is still running `claude`, before it resumes the session.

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

## Questions

- `--disallowedTools AskUserQuestion,PowerShell`. A step that needs Nick writes `question.md` and ends; the app resumes the
  session with the answer (the design's pattern; `AskUserQuestion` headless isn't documented).
- **Tested:** on Windows, a builder ran `npm test` through the **PowerShell** tool, which no `Bash(...)` rule matches,
  so it raised a card. The step rules and the never-trust list are written and tested for Bash only, so steps don't
  get the PowerShell tool. A comma-separated `--disallowedTools "AskUserQuestion,PowerShell"` removed both from
  init's `tools` and kept `Bash`.

## Still to test

- The `--input-format stream-json` wire format, for the card's message box mid-run.
- Whether `claude --resume <id>` in a VS Code terminal or panel picks up a step's session ("Open in VS Code").
