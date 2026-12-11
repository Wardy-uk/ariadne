# Patterns

- The state machine is a pure reducer: `transition(job, event, at) → { job, effects, rejected }`. The runner carries out effects and feeds events back. Don't put I/O or `Date.now()` in it.
- An event that doesn't apply returns `rejected` with the job unchanged. Never throw for a stale or double-clicked event.
- A step's session ends → the machine checks what it left (brief.md, plan.md, findings.md, a diff) and either starts the next step or stops the card with a reason. Nothing stops silently.
- Sessions: the author (understand, plan) and the builder (build, fix) are resumed; every review and recheck is a fresh session. A reviewer never resumes the builder's session.
- Fix and recheck stay in the Review column; the card never moves backwards.
- Imports use the `.js` extension (NodeNext ESM), even from `.ts` files.
- The runner owns all I/O (`src/runner/`). It dispatches an event, saves the job, then carries out the effects; anything async dispatches its own event when it ends. After `halt()`/`stop()` nothing touches the store.
- Every step run is a row in `step_runs` with its pid and `apiKeySource`. Restart = mark unfinished runs interrupted (killing a pid only if it is still `claude`), then `AppRestarted` to every running job.
- The runner reads two lines from the handover files: `Visible change: yes|no` (brief.md) and `Open findings: N` (findings.md). The method plugin's skills write them; `test/method/method.test.ts` pins every line and file the app relies on, so change a skill and that test together.
- Step instructions live in `method/skills/<step>/SKILL.md`, not in code. `prompts.ts` adds only the job's context.
- The window never decides anything: it draws `boardOf(jobs)` and sends Nick's answers (`ANSWERS` in `src/app/api.ts`) through the same runner calls as `ctl`. New screen logic goes in `src/app/board.ts`, with a test.
- To see the app from a session: start it with `--remote-debugging-port`, evaluate in the page over CDP, and capture its window with PrintWindow; the screen itself is Nick's live desktop.
