# Feedback to Jira

ARIADNE raises feedback as Jira work items through twg, with no approval card (Nick's decision, 13 Dec 2026). It is
the one Jira write that passes no card, and it covers only creating a feedback work item, commenting on an open one,
and attaching its screenshot. Every job's own Jira writes (claim, PR, merged) keep their cards.

Two sources:

- **People:** the header's Feedback button, on every screen: what happened and what you expected, a type (bug,
  confusing, idea) and, if ticked, a screenshot of the window. ARIADNE adds its version, the screen and the open job's
  id.
- **Agents:** each Claude step writes `.work-loop/friction.md` (cards it kept hitting, unclear parts of the brief,
  workarounds; files and steps by name only), or `none`. The runner keeps each step's note on the job and removes the
  file. When the job enters Done (merged, closed, phase added), the notes other than `none` go out as one item.

## Settings: `<data>/feedback.json`

```json
{
  "space": "ND",
  "owner": "<the feedback owner's email or account id>",
  "issueType": "Task",
  "fields": { "Work Classification": "General Maintenance" }
}
```

- `space` and `owner` are required. The owner is looked up with `twg user get <owner>` when the first item is sent.
- `issueType` is optional: `Task` when missing.
- `fields` is optional: extra fields by name, each sent as `--field "<name>=<value>"`. ND's Task needs Work
  Classification (below), so ND's file must have it.
- No `token`, `key`, `secret` or `password`-like field: the file is refused.
- With no file, or a bad one, nothing is sent: items are kept, and the board says why.

## Guards

- Every text sent (summary, description, comment) is scanned for anything secret-looking (tokens, keys, `password=`,
  `Bearer`, connection strings, `scheme://user:pass@`). Each is replaced by `[removed]`, and the item says how many.
- An agent note loses fenced and indented code blocks (`[code removed]`) and is cut at 2,000 characters.
- Before creating, ARIADNE reads the open `ariadne-feedback` items in the space. One with a similar summary gets a
  comment instead of a new item.
- At most 10 agent sends (creates or comments) a day per copy, from local midnight. People's feedback is never capped.
- Every item is saved in ARIADNE's store before it is sent. A failed send, twg signed out, Setup's twg account hold or
  a missing feedback.json keeps it queued with why; it is retried every 5 minutes, at startup and when twg signs in.

## ND, as read with the Jira API (13 Dec 2026)

Read with `twg jira space issue-types --id-or-key ND` and
`twg -o json jira workitem field create-metadata --space ND --type Task`.

Issue types in ND (Nurtur Development): Task (10300), Bug (1), Epic (6), Feature Story (11177), Platform Story (11178),
Innovation Story (11211).

The type used is **Task** (`DEFAULT_ISSUE_TYPE`): feedback is a small, distinct piece of work, and a bug report is only
one of its three kinds. The feedback type (bug, confusing, idea) goes in the summary's prefix and the description, not
in a field.

Task's create metadata lists 44 fields. Exactly one is required:

| Field | Id | Kind | Allowed values |
|---|---|---|---|
| Work Classification | customfield_14147 | option | General Maintenance; Technical Hardening / Debt; New Enhancement / Feature; Enhancement Only for 1 Client; Scientific Advancement (R&D); Exceptional Cost/Time Saving (to be approved by CFO) |

ND's `feedback.json` sets it to General Maintenance through `fields`. The create sends nothing else: space, type,
summary, description (plain), assignee, the `ariadne-feedback` label, and the settings' `fields`.

twg's flags were checked with `twg help describe`: `jira workitem create` (`--space`, `--type`, `--summary`,
`--description-file`, `--description-format plain`, `--assignee`, `--labels`, `--field`), `jira workitem comment create`
(`--issue-id`, `--body-file`, `--body-format plain`), `jira workitem attachment upload` (`--issue-id`, `--file`) and
`user get [account-id]` (an id, profile URL, exact name or email).
