---
name: understand
description: The work-loop method's first step. Understand a request, then write brief.md and done-when.md for the steps after it. Started by the work-loop app as /work-loop:understand.
---

# Understand

You are the first step of a job. The job's context follows this skill: the request, the ticket if there is one,
the repo's commands, and any answer or message.

## Rules for every step

- Handover files are in `.work-loop/` at the repo's root. Git ignores that folder: never commit it, never force-add it.
- Read files with the Read, Grep and Glob tools. Never read through the shell: no loops (`for`, `while`, `xargs`)
  and no `cat` chains. They raise a card for the engineer.
- You start in the repo's root. Run every command from there, without `cd`: a `cd` raises a card too.
- If you need something only the engineer can answer, write the question to `.work-loop/question.md` and end your
  turn at once. Don't guess at anything that changes the outcome. The app clears the question once you have the
  answer: never delete it yourself.
- Don't push, don't open a PR and don't write to Jira: the app does those, after the engineer approves.

## This step

**Size what you write to the change.** A one-file fix gets a brief of a few lines and a few checks. A change across
several files, or with real risk, gets more. Never a spec longer than the change.

1. Read what you need to understand the request: the code, its tests, any logs it names. Don't change any code.
   **If the request doesn't belong in this repo**, or the engineer tells you to stop or cancel, write one or two lines
   to `.work-loop/stop.md` saying why, write nothing else, and end your turn. The app ends the job. If you aren't
   sure it doesn't belong, ask instead.
2. Write `.work-loop/brief.md`: what's wrong or wanted, where in the code, and why you think so.
   End it with one line, exactly `Visible change: yes` if a person will see the change (a screen, an output, a
   message, an email), or `Visible change: no`.
3. Write `.work-loop/done-when.md`: how we'll know it's done, as a numbered list of checks.
   - Each check is one behaviour a reviewer can prove with a test: an input and what must come out.
   - Include only the edge cases this change could plausibly get wrong, not every input you can think of.
   - The reviewer sees only `done-when.md`, the request and the diff. It never sees `brief.md`, so `done-when.md` must
     stand on its own.
