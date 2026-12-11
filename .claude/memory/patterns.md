# Patterns

- The state machine is a pure reducer: `transition(job, event, at) → { job, effects, rejected }`. The runner carries out effects and feeds events back. Don't put I/O or `Date.now()` in it.
- An event that doesn't apply returns `rejected` with the job unchanged. Never throw for a stale or double-clicked event.
- A step's session ends → the machine checks what it left (brief.md, plan.md, findings.md, a diff) and either starts the next step or stops the card with a reason. Nothing stops silently.
- Sessions: the author (understand, plan) and the builder (build, fix) are resumed; every review and recheck is a fresh session. A reviewer never resumes the builder's session.
- Fix and recheck stay in the Review column; the card never moves backwards.
- Imports use the `.js` extension (NodeNext ESM), even from `.ts` files.
