# The ARIADNE method

A Claude Code plugin with one skill per step of a job. ARIADNE (the app) loads it with `--plugin-dir` and starts each
step's session with `/work-loop:<step>`, followed by the job's context: the request, the ticket, the base commit, the
repo's commands from `repos.json`, and any answer or message. The commands are `test`, `testFile` (runs the test
files named after it, for a test a step has just written) and `lint`, `typecheck` and `build`; reviewers may run
only these.

It works in plain Claude Code too: `claude --plugin-dir <this folder>`, then `/work-loop:understand <request>`.

What the app reads back is fixed, and every skill must keep it:

| File (in `.work-loop/`) | Written by | The app reads |
|---|---|---|
| `brief.md` | understand | first lines `Title: <under 60 characters>` and `Summary: <one line>`, for the card (a ticket job keeps its ticket's title); then `Outcome: change` and `Why: <one line>` (triage: a brief with no `Outcome` reads as a code change; `answer` or `handoff` need their own file, below, or the job stops); a `## Files` list, `- path (~N lines)`, other repos as `<repo>:<path>`, which the app measures against the size limits when no plan step follows; a last line `Visible change: yes` or `Visible change: no` |
| `done-when.md` | understand | that it exists; it is all the reviewer gets beside the request and the diff |
| `plan.md` | plan | that it exists; its `## Files` list (`- path (~N lines)`, other repos as `<repo>:<path>`), which the app measures against the size limits (5 files, about 200 changed lines, any migration or schema file, one repo: a repo's `small` and `neverSmall` in `repos.json` change them) and shows on the plan card |
| `plan.md` | plan-phase | exactly one ```` ```json ```` block, `{ "goal"?, "phase": { "name", "jobs": [ … ] } }`: each job `id`, `request`, `repo`, `dependsOn` (real needs only), `doneWhen`, `moscow` (must, should, could or wont; the list's order is the preferred order), and where they apply `questions`, `done`, or `"kind": "add-repo"` with `cloneUrl`. Checked with the project file's rules (`parsePhasePlan`) before the gate; added to the project's file on approve |
| `summary.md` | build, fix | for the PR: a first line `# <title under 70 characters>`, then what changed |
| `findings.md` | review, recheck | a last line `Open findings: N`; for the PR, the headings `## N. <what> (open\|cleared)` and a `Tests: <command> <result>` line |
| `question.md` | any step | the question for the engineer; the step ends at once. The app clears it when it passes the answer on |
| `finding.md` | understand | an Answer, for a ticket that is not a code change: a first line `Summary: <one line>`, then `## Asked`, `## Found`, `## Evidence`, `## Suggested reply` (text for a person to send: ARIADNE never sends a customer anything) and `## Still unknown`. The job ends in Done as Answered, `finding.md` is shown on the job, and a ticket job's card shows its exact text, editable, to post: as a comment on an ND ticket, and on a linked NT ticket only as an internal note (read back as internal), never a public comment. Nothing posts before that card is answered. An investigation may end in it too |
| `handoff.md` | understand | a Hand off, for work too big for ARIADNE: `Summary: <one line>` and `Limit: <which limit>`, then `## Where`, `## What's involved`, `## Suggested approach`, `## Why it's too big` and `## Branch`. Writing it raises a card for the engineer, "Too big for ARIADNE?", and the job waits: it never ends by itself. Hand off to proper dev ends the job as handed off (its own state, neither merged nor cancelled), and the app commits any work on the branch and writes the true branch and commit into `## Branch`. Carry on removes the file and runs understand again on its session, told the engineer chose to carry on, so it writes the brief. The same card is raised at plan time and at the size tripwire (after build or fix); there the app writes this file itself from the brief and plan if Hand off is chosen. Nothing is removed on Hand off, and an investigation may write it too |
| `stop.md` | understand | that it exists, and its text as the reason: the request doesn't belong in this repo, or the engineer said stop. The app ends the job (never for a ticket that is merely not code: that is `finding.md`) |
| `friction.md` | every step, as it ends (finished or asking) | its text, or `none`: approval cards it kept hitting, unclear parts of the brief, workarounds; files, commands and steps by name only, never code, file contents, ticket text or customer details. Read and removed as the step ends (a reviewer's from its own copy), kept on the job, and raised as one feedback item in Jira when the job enters Done (`docs/feedback.md`); `none` raises nothing |
| `update.md` | update (Bring up to date) | shown on the job screen: each conflicted file and how it was resolved, and the checks run. The app pushes only once the merge is committed (no `MERGE_HEAD`, the trunk in `HEAD`, nothing uncommitted) |

Every skill tells its step to read files with the Read, Grep and Glob tools, never shell loops or `cat` chains: a
loop isn't matched by any allow rule, so it raises a card for the engineer.

Each skill holds the shared rules itself: a reviewer can't read files outside its own folder, so a shared file
would be out of its reach.
