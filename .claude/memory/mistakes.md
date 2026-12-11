# Mistakes Log
# Claude adds a line here every time it makes an error. Read at session start.
# Format: - YYYY-MM-DD: [what went wrong] → [what to do instead]
- 2026-12-11: an Edit's old_string began partway through a comment line, so it didn't match, and I blamed CRLF → copy old_string from whole lines as written; check the line's start before guessing at line endings.

