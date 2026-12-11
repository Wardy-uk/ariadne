# Mistakes Log
# Claude adds a line here every time it makes an error. Read at session start.
# Format: - YYYY-MM-DD: [what went wrong] → [what to do instead]
- 2026-12-11: an Edit's old_string began partway through a comment line, so it didn't match, and I blamed CRLF → copy old_string from whole lines as written; check the line's start before guessing at line endings.

- 2026-12-11: a restart test halted the runner once a pid was recorded, before the fake had written its session, so the state it meant to delete wasn't there yet → wait for the effect itself (the file exists), not a sign that comes before it.
- 2026-12-11: runner tests that spawn node several times per step ran past Vitest's 5 s default on Windows and failed 1 run in 4 → give process-spawning test files a longer timeout (vi.setConfig) from the start, and run a new suite several times before calling it stable.
- 2026-12-11: Windows paths with backslashes in a test, written through a bash heredoc, came out with single backslashes and broke the file → write such literals with the Edit tool, or use forward slashes where the code under test accepts them.
