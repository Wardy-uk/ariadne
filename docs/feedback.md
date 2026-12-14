# Feedback to Jira

ARIADNE raises feedback as Jira work items through twg, with no approval card (Nick's decision, 13 Dec 2026). It is
the one Jira write that passes no card, and it covers only creating a feedback work item, moving that new item to To
Do, commenting on an open one, and attaching its screenshot. Every job's own Jira writes (claim, PR, merged) keep their
cards.

Two sources:

- **People:** the header's Feedback button, on every screen: what happened and what you expected, a type (bug,
  confusing, idea) and, if ticked, a screenshot of the window. ARIADNE adds its version, the screen and the open job's
  id.
- **Agents:** each Claude step writes `.work-loop/friction.md` (cards it kept hitting, unclear parts of the brief,
  workarounds; files and steps by name only), or `none`. The runner keeps each step's note on the job and removes the
  file. When the job enters Done (merged, closed, phase added), the notes other than `none` go out as one item.

## Built-in default

Every copy of ARIADNE, a clone or an installed one, carries its own settings (`DEFAULT_FEEDBACK_SETTINGS` in
`src/core/feedback.ts`, the one place), so there is no file to set up. They follow the rules of the NT-escalation
automation that raises ND items ("NT: escalated to DevOps raises the ND item"), so a feedback item shows on the Chapter C
(DevOps) / BAU board instead of sitting in TO SCOPE / TRIAGE (ND-950 did, 14 Dec 2026):

| Setting | Value |
|---|---|
| space | `ND` |
| issue type | `Bug` when the feedback type is bug (`bugIssueType`); `Task` otherwise (`issueType`: confusing, idea and an agent's friction note) |
| fields | Chapter `customfield_15392` = Chapter C (DevOps), option `14791`; Squad `customfield_15391` = BAU, option `14786`; Work Classification `customfield_14147` = General Maintenance, option `13596` |
| owner | Nick, by his Jira account id `712020:f108bd7f-b362-41d7-83ca-f8c0c0bbac65` (`twg user get` takes an id or an email) |
| after creating | moved to To Do with the transition named `Ready for DevOps work` |

The same three fields go on a Bug and a Task. Fields are set by id, never by name, and each option by its id: twg's
`--field` takes JSON when a value parses as JSON, so an option goes as `--field 'customfield_15392={"id":"14791"}'`. In
settings, an id-keyed field whose value is all digits is sent that way (`fieldArgs`); any other field is sent as
`--field "<name>=<value>"`.

**Not applied, on purpose** (they belong to NT escalations): Story Type (Support is for NT escalations), Escalation
Ticket ID, BC Account, the Developer Escalations link, notes on an NT ticket, the Guild and Starberry rules, and
priority copying. The reporter stays whoever's twg sends it.

It holds no token, key or secret: twg keeps its own login. What feedback needs is **twg signed in** on the Setup
screen. While twg is missing or signed out, items stay queued and the board says "Feedback waits for twg: sign in on
the Setup screen" (or "...install it on the Setup screen"). If Jira refuses the create (no permission in ND, a field
rejected), the item stays queued with Jira's reason, on one line. Queued items are retried every 5 minutes, at startup
and when twg signs in, so anything queued before the default existed goes out once twg is signed in.

### The move to To Do

Once a new item is created, ARIADNE lists its transitions (`twg jira workitem transition --id <KEY>`, no
`--transition-id`: a listing, a read), finds the one named `Ready for DevOps work` (case ignored) and runs it with its
numeric id (`--transition-id <id>`). Never by status name: ND offers two transitions to To Do ("Ready for Engineering"
is the other), and twg refuses the status name as ambiguous.

If the transition isn't offered, or the move fails, the item **stays sent** (it is not kept or queued, which would
create it twice) and the form's line says so: "Sent as ND-951; left in its first status: 'Ready for DevOps work' wasn't
offered". A comment on a similar open item makes no transition.

## Override: `<data>/feedback.json`

An optional file that **replaces the default whole**: nothing is merged in from it, so a file with no `fields` sends no
extra fields, and one that sets `fields` sends exactly those. This is the default, written out as a file:

```json
{
  "space": "ND",
  "owner": "712020:f108bd7f-b362-41d7-83ca-f8c0c0bbac65",
  "issueType": "Task",
  "bugIssueType": "Bug",
  "fields": {
    "customfield_15392": "14791",
    "customfield_15391": "14786",
    "customfield_14147": "13596"
  }
}
```

- `space` and `owner` are required. The owner is looked up with `twg user get <owner>` when the first item is sent.
- `issueType` is optional: `Task` when missing.
- `bugIssueType` is optional: the type for a bug feedback. When it is missing, a bug is created as `issueType` too, so a
  file that names only `issueType` keeps one type for everything.
- `fields` is optional: extra fields, by id and option id (as above) or by name (`"Work Classification": "General
  Maintenance"`, sent as `--field "<name>=<value>"`). If the space's issue type has a required field (ND's Task and Bug
  need Work Classification, below), the file must give it.
- No `token`, `key`, `secret` or `password`-like field: the file is refused.
- A file that is there but bad (not JSON, missing `space` or `owner`, a key-like field, unreadable) sends nothing: items
  are kept, and the board says what is wrong with it. It is never swapped silently for the default. Fix or remove the
  file and the queued items go out on the next retry (with the default, once it is removed).
- The To Do move is not part of the file: it runs for every new item, in any space that offers a transition named
  `Ready for DevOps work`; a space that doesn't gets the "left in its first status" line and nothing else.

## Guards

- Every text sent (summary, description, comment) is scanned for anything secret-looking (tokens, keys, `password=`,
  `Bearer`, connection strings, `scheme://user:pass@`). Each is replaced by `[removed]`, and the item says how many.
- After that scan, every text has email addresses replaced by `[email]` (`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`)
  and phone numbers by `[phone]` (`\+?\d[\d ()-]{7,}\d`). Neither is counted in "removed N things". The phone pattern is
  the automation's: it also takes any run of 9 or more digits, spaces, brackets and dashes (an id, a timestamp such as
  `2026-12-14 10`), and a number's opening bracket stays (`([phone]`). The secret scan goes first, since a 32+ hex run is
  a secret and not a phone number.
- The summary is `[Bug] <first line>` (or `[Idea]`, `[Confusing]`, `[Friction]`), cut at a word to at most 230
  characters, prefix included, ending in `…`. It is cut from the masked text, so a cut never leaves half an address.
- An agent note loses fenced and indented code blocks (`[code removed]`) and is cut at 2,000 characters.
- Before creating, ARIADNE reads the open `ariadne-feedback` items in the space. One with a similar summary gets a
  comment instead of a new item.
- At most 10 agent sends (creates or comments) a day per copy, from local midnight. People's feedback is never capped.
- Every item is saved in ARIADNE's store before it is sent. A failed send (Jira's reason), twg missing or signed out,
  Setup's twg account hold or a bad feedback.json keeps it queued with why; it is retried every 5 minutes, at startup
  and when twg signs in.
- The only twg commands feedback runs (`FEEDBACK_COMMANDS`, held by a test): `user get`, `jira workitem query`, `jira
  workitem create`, `jira workitem transition` (the new item only), `jira workitem comment create` and `jira workitem
  attachment upload`.

## ND, as read with the Jira API (13 and 14 Dec 2026)

Read with `twg jira space issue-types --id-or-key ND` and
`twg -o json jira workitem field create-metadata --space ND --type Task` (13 Dec) and
`twg -o json jira workitem field create-metadata --space ND --type Bug` (14 Dec).

Issue types in ND (Nurtur Development): Task (10300), Bug (1), Epic (6), Feature Story (11177), Platform Story (11178),
Innovation Story (11211).

The type used is **Task** (`DEFAULT_ISSUE_TYPE`) for confusing, idea and friction feedback: each is a small, distinct
piece of work. A feedback of type bug is a **Bug** (`DEFAULT_BUG_ISSUE_TYPE`), as the automation makes a Bug for an
Incident and a Task otherwise. The feedback type also goes in the summary's prefix and the description.

Task's create metadata lists 44 fields. Exactly one is required:

| Field | Id | Kind | Allowed values |
|---|---|---|---|
| Work Classification | customfield_14147 | option | General Maintenance (13596); Technical Hardening / Debt (13667); New Enhancement / Feature (13597); Enhancement Only for 1 Client (13598); Scientific Advancement (R&D) (13599); Exceptional Cost/Time Saving (to be approved by CFO) (13600) |

Bug's create metadata (`--type Bug`) lists 45 fields. Again exactly one is required, the same one with the same options:
**Work Classification** (`customfield_14147`). So the default needs nothing more for a Bug than for a Task. Bug's one
more field than Task is not required and is not set. The fields the default sets are optional on both types, as read:

| Field | Id | Kind | Allowed values |
|---|---|---|---|
| Chapter | customfield_15392 | option | Chapter A (14789); Chapter B (14790); Chapter C (DevOps) (14791) |
| Squad | customfield_15391 | option | BAU (14786); Innovation (14787); Platform (14788) |

The metadata also lists Story Type (`customfield_15014`), Escalation Ticket ID (`customfield_14460`), BC Account Number
(`customfield_14626`) and Guild (`customfield_15393`): the NT-escalation rules set them; feedback does not.

The create sends nothing else: space, type, summary, description (plain), assignee, the `ariadne-feedback` label, and the
settings' `fields`.

twg's flags were checked with `twg help describe`: `jira workitem create` (`--space`, `--type`, `--summary`,
`--description-file`, `--description-format plain`, `--assignee`, `--labels`, `--field`, which takes a `customfield_*` id
or a name and parses a value as JSON when valid), `jira workitem transition` (`--id`, `--transition-id`; with no
`--transition-id` it only lists), `jira workitem comment create` (`--issue-id`, `--body-file`, `--body-format plain`),
`jira workitem attachment upload` (`--issue-id`, `--file`) and `user get [account-id]` (an id, profile URL, exact name or
email).
