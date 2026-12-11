# CLAUDE.md: work-loop (DevOps Work Loop)

Runs a dev job (an ND ticket or a feature) as short headless Claude Code sessions (understand, plan, build,
independent review, fix, PR) and shows each job as one card on a board. Phase 1: Nick only, on his laptop.

The spec is in the vault: `Projects/DevOps Work Loop/DevOps Work Loop — Design.md` and
`Phase 1 handoff — engine, method and desktop app.md`. Read the handoff's "Already decided" list before changing course.

At session start, read `.claude/memory/mistakes.md`.

## Stack

TypeScript (ESM, strict), Node 24, Vitest. Coming: Electron + React (desktop app), SQLite (job state).

## Commands

```
npm test           # vitest run
npm run typecheck  # tsc --noEmit
```

## Layout

| Path | What |
|---|---|
| `src/core/job.ts` | The job model (plain data) and `waitsOnYou`, the one rule for "waits on you" |
| `src/core/machine.ts` | The state machine: `transition(job, event, at)` returns the new job and the effects. Pure |
| `src/core/scheduler.ts` | Which queued jobs may start (3 slots by default) |
| `test/core/` | Unit tests for the above |

## Rules that are easy to break

- **Nick's subscription only.** Steps run the unmodified `claude` command headless (`claude -p`) under Nick's login.
  Never the Agent SDK, never `ANTHROPIC_API_KEY` in the app's environment, never `--bare`. The app never sees a token.
- **Check every Claude Code flag against the current docs** (code.claude.com: headless, cli-reference, hooks, mcp). Not from memory.
- **The machine is pure.** No I/O, no clock in `src/core/machine.ts`; callers pass `at`. Every new move gets a test.
- **One rule for waiting.** Anything that shows "waits on you" calls `waitsOnYou(job)`. Never derive it elsewhere.
- **No secrets or ticket content in the repo or logs.** Ticket content lives in the job's worktree, which is git-ignored.
- **Jira is never written without an approval card in that job.** Approval never carries over.
- Commit on a working branch. Push only when Nick says. No Co-Authored-By lines.

After every slice, update this file's Layout table.
