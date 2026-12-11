# The work-loop method

A Claude Code plugin with one skill per step of a job. The work-loop app loads it with `--plugin-dir` and starts each
step's session with `/work-loop:<step>`, followed by the job's context: the request, the ticket, the base commit, the
repo's commands from `repos.json`, and any answer or message.

It works in plain Claude Code too: `claude --plugin-dir <this folder>`, then `/work-loop:understand <request>`.

What the app reads back is fixed, and every skill must keep it:

| File (in `.work-loop/`) | Written by | The app reads |
|---|---|---|
| `brief.md` | understand | a last line `Visible change: yes` or `Visible change: no` |
| `done-when.md` | understand | that it exists; it is all the reviewer gets beside the request and the diff |
| `plan.md` | plan | that it exists |
| `findings.md` | review, recheck | a last line `Open findings: N` |
| `question.md` | any step | the question for the engineer; the step ends at once |

Each skill holds the shared rules itself: a reviewer can't read files outside its own folder, so a shared file
would be out of its reach.
