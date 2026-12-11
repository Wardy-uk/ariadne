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
- The hook command gets a `timeout` in seconds. How long Nick may take before the step must be deferred is decided in
  the runner.
- With no hook and no prompt tool, `-p` denies anything that needs approval (docs: headless).
- `--permission-prompt-tool`'s input and output aren't documented in a page that could be read, so it is not used.

## Questions

- `--disallowedTools AskUserQuestion`. A step that needs Nick writes `question.md` and ends; the app resumes the
  session with the answer (the design's pattern; `AskUserQuestion` headless isn't documented).

## Still to test in slice 2

- The `--input-format stream-json` wire format, for the card's message box mid-run.
- `--plugin-dir <path>` for the method plugin (docs: cli-reference; load errors show in init `plugin_errors`).
- Whether `claude --resume <id>` in a VS Code terminal or panel picks up a step's session ("Open in VS Code").
