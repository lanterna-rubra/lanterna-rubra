# Fixes

A recipe may come with a fix: code, or a few declarative steps, that changes a repository so
that the recipe's check passes. On a server, a fix becomes **one pull request** — opened by the
installation's GitHub App, for people to review. Lanterna Rubra never merges anything.

A fix is never trusted. Before anything is sent, the engine applies the change to a copy of the
repository's content and runs the check again, and every check the recipe depends on. Only a
change after which all of them pass is delivered ([what is checked](#what-is-checked-before-anything-is-sent)).

- [What this version does](#what-this-version-does)
- [From a read-only installation to the first pull request](#from-a-read-only-installation-to-the-first-pull-request)
- [Asking for a fix](#asking-for-a-fix) · [When it cannot be asked for](#when-it-cannot-be-asked-for)
- [The pull request](#the-pull-request) · [What happens to it afterwards](#what-happens-to-it-afterwards)
- [Stopping everything](#stopping-everything) · [Limits](#limits)
- [Who can write](#who-can-write) · [What it never does](#what-it-never-does) ·
  [What is not built yet](#what-is-not-built-yet)

## What this version does

A person asks for the fix of one failing recipe in one repository — in the web UI, with
`lr server fix`, or through the [API](api.md) — and gets a pull request, or only the change as
a diff. Every night the server looks at the pull requests it opened and follows what people did
with them.

Nothing is opened by itself yet: `fix.mode: auto` in a [policy](policies.md) and campaigns
across many repositories come with the rest of this milestone
([what is not built yet](#what-is-not-built-yet)).

## From a read-only installation to the first pull request

An installation writes nothing until three things are true. Until then every run is exactly
what it was before, and no request that can change anything is made.

**1. The App may write.** Add two repository permissions to the [GitHub App](github-app.md):

| Permission | Level | Used for |
|---|---|---|
| **Contents** | Read and write | The branch and the commit of a fix. |
| **Pull requests** | Read and write | Opening, updating, commenting on and closing its pull requests. |
| **Workflows** | Read and write | Only if fixes are to change files under `.github/workflows/` — see [Limits](#limits). |

An organization owner has to approve the new permissions for each organization the App is
installed on; until then the App keeps what it had.

**2. The connection says so.** In `lanterna-rubra.yml`:

```yaml
connections:
  - id: main
    provider: github
    organization: your-organization
    mode: read-write        # the default is read-only
```

The mode in effect is the lesser of what is declared and what GitHub grants. A connection
declared `read-write` whose App lacks a permission stays read-only, and says which one is
missing.

**3. A `remediator` is running.** It is the one part of the server that writes to
repositories. The `all` role includes it; in a deployment by roles it is a process of its own
([Operations](operations.md#roles-and-deployments)). A token in `LR_GITHUB_TOKEN` in place of
an App can never write.

Then look:

```console
$ lr server remediation
Writing is not paused.
  remediator: server-1-4f2a…
  connection main: read-write
  fixes: none
```

A connection that cannot be written to is listed as `read-only`, with the reason — not
declared, a permission not granted, no remediator running.

**A first week.** Set `remediation.dryRun: true`. Everything happens except delivery: fixes
are generated, checked, stored and shown as diffs, and no request that changes anything is
made. When what they show is what you expect, turn it off.

## Asking for a fix

In the web UI: a repository's page marks each failing recipe that comes with a fix with
**Fix…**. The page behind it has two buttons.

- **Propose fix** — generate the change, check it, and open the pull request.
- **Show the change first** — stop at the checked change, and show it as a diff. Nothing is
  delivered. This also works on a read-only connection: it needs nothing but reading.

From a terminal:

```console
$ lr server fix your-organization/billing-api license-exists --preview
fix 12  license-exists on your-organization/billing-api: change only
  Add a LICENSE
  Only the change was asked for: nothing is delivered.
  files: 1 added — LICENSE
  asked for by ci at 2026-12-17T09:14:02.000Z

--- /dev/null
+++ b/LICENSE
@@ -0,0 +1,3 @@
+…

$ lr server fix your-organization/billing-api license-exists --wait
fix 13  license-exists on your-organization/billing-api: open
  Add a LICENSE
  pull request: https://github.com/your-organization/billing-api/pull/41
  files: 1 added — LICENSE
  asked for by ci at 2026-12-17T09:15:40.000Z
```

`lr server fixes` lists fixes and what became of them; `lr server fixes --id 13 --diff` shows
one with its history and its change ([reference](reference.md)).

A fix is carried out by a run of its own kind, `fix`, which waits its turn behind a run in
progress. The change is generated on the head of the default branch as it is at that moment,
and the diff is the same one `lr fix` prints for that content and catalog — it is the same code.

### What is checked before anything is sent

| The fix… | Outcome |
|---|---|
| throws, or returns no title and body | Rejected. |
| changes nothing | Rejected. |
| names a path outside the repository, or inside `.git` | Rejected. |
| changes more than `remediation.maxFiles` files or writes more than `remediation.maxChangeSetMb` | Rejected. |
| touches a path matched by `remediation.forbiddenPaths` | Rejected, with the path. |
| touches a workflow file where that is not allowed | Rejected, with the path. |
| leaves the check failing, or breaks a recipe it depends on | Rejected. |
| is no longer needed: the recipe passes on the current head | Ends as *not needed*. |

A rejected fix is recorded with its reason and makes no request to the provider at all.

### When it cannot be asked for

The server says so at once, with `409` and one of these codes, and the UI shows the reason in
place of an enabled button:

| Code | Meaning |
|---|---|
| `read_only` | The connection cannot be written to — and why. The change can still be shown. |
| `no_fix` | The recipe has no fix. |
| `fix_disabled` | A policy sets `fix.mode: disabled` for the recipe here. |
| `not_failing` | The recipe does not fail here, is exempt, or is not applied. |
| `fix_in_progress` | A fix for this recipe here is under way, or its pull request is open. |
| `declined` | A person closed the last pull request for it; see below. |
| `paused` | [Everything is stopped](#stopping-everything). |
| `repository_limit` | The repository already has `remediation.maxOpenPerRepository` open pull requests of ours. |

## The pull request

| | |
|---|---|
| Branch | `lanterna-rubra/<recipe-id>`. One branch and at most one open pull request per recipe and repository. |
| Commit | One commit holding exactly the change, on top of the exact commit the fix was checked on. It is made as the App, and GitHub shows it as **Verified**. |
| Title | The fix's title, behind `remediation.titlePrefix`. |
| Body | What is wrong (the check's message), why the standard exists (the recipe's description and link), what the pull request changes, and what to do if the change is not wanted — with your own words from `remediation.exemptionHelp`. Text that comes from a recipe cannot mention people or close issues. |
| Footer | A comment a machine can read: recipe, version, the hash of the change. |
| Labels | `lanterna-rubra` and the recipe's category — where the repository already has labels of those names. None is created. |

Delivery is a sequence of steps that each look first at what is already there. A server that
stops in the middle continues where it stopped; nothing is opened twice.

## What happens to it afterwards

In every run the server reads the state of its open pull requests, in batches.

| What happened | What the server does |
|---|---|
| **Merged** | The fix ends as *merged*. The run evaluates the new head; when the recipe passes, the finding closes as fixed, and the record says that this pull request fixed it. If the recipe still fails, the finding stays open and a new fix can be asked for. |
| **Closed by a person**, or its branch deleted | The fix ends as *declined*. Nothing is proposed for that finding by itself for `remediation.declineCooldownDays`. A person may still ask, on purpose: `--override`, or `"override": true` — and that it was overridden is in the audit log. |
| **A person pushed to the branch** | From then on the branch is theirs. The server never moves it and never deletes it. If the finding is resolved another way, it says so once in a comment and leaves the pull request open. GitHub's own *Update branch* does not count as a person's commit. |
| **No longer needed** — fixed by hand, exempted, the recipe removed or no longer applied, its fix disabled | The pull request is closed with a comment that says which, and its branch is deleted. This is not a decline: nothing cools down. |
| **The recipe changed**, or the pull request can no longer be merged | The fix is generated again on the current head and the same pull request is updated in place, with a comment. A base branch that merely moved is left alone. |
| **The repository** was archived, deleted or left the scope | The fix ends as *abandoned*. Nothing is written. |

## Stopping everything

Two switches, either of which stops every write to every repository at once — also for work
under way, which stops before its next request and is completed after the pause, not begun
again:

- `remediation.paused: true` in the control repo;
- an operator's pause: `lr server remediation pause --reason "…"`, or
  `POST /remediation/pause`. `lr server remediation resume` undoes it. Both are in the audit
  log with who and why.

A pause declared in the control repo can only be lifted there.

## Limits

All in the `remediation` section of [`lanterna-rubra.yml`](configuration.md):
`maxOpenPerRepository`, `maxFiles`, `maxChangeSetMb`, `forbiddenPaths`, `declineCooldownDays`,
`titlePrefix`, `exemptionHelp`, `labels`, `dryRun`, `paused`. The limits per run
(`maxNewPerRun`, `maxNewPerRecipePerRun`) and the decline threshold are read and validated now
and take effect with auto mode.

**Workflow files.** A fix may change files under `.github/workflows/` only where the connection
says `allowWorkflows: true` **and** the App was granted *Workflows: Read and write*. Otherwise
such a fix is rejected before anything is sent.

Requests that create content are paced per connection, well under the limits GitHub documents
for them, apart from the pace of reading.

## Who can write

Only the `remediator`. For each delivery it mints a token for that one repository, with
`contents: write` and `pull_requests: write` and nothing else, uses it, and drops it. Tokens
are never stored and never logged.

Workers — which run recipes, and fixes — are only ever handed tokens that can read, whatever
the App may do: the scheduler asks GitHub for read permissions by name. A recipe's code runs in
the sandbox and sees no token at all.

An installation that wants the key that can write on one machine and nowhere else can give the
remediator an App of its own: `LR_GITHUB_WRITE_APP_ID` and `LR_GITHUB_WRITE_PRIVATE_KEY_FILE`
([configuration](configuration.md)). The first App then needs no write permission.

## What it never does

With write access, whatever the mode and whatever a recipe says:

- **Merge, approve, or turn on auto-merge.** What is merged is decided by people and by the
  repository's own rules.
- **Push to a default branch,** or to any branch it did not make. Every change is a commit on
  `lanterna-rubra/<recipe-id>`, offered as a pull request.
- **Overwrite a person's commits.** A branch somebody pushed to is theirs from then on.
- **Open a second pull request for the same thing.** One recipe in one repository has at most
  one open pull request and one branch.
- **Create labels, or mention people.** Text from a recipe is made inert before it is posted.
- **Deliver a change it did not check,** or one made on another commit than the one its
  pull request starts from.

## What is not built yet

- **Auto mode and campaigns.** `fix.mode: auto` is recorded and opens nothing. The limits per
  run and the breaker for recipes whose pull requests are often declined come with it.
- **`lr preview`**: evaluating a recipe from a branch of the control repo across the estate
  without recording anything.
- **Figures**: pull requests opened, merged and declined per recipe and per group, in the
  snapshots and on the overview. A fixes page across all repositories and a remediation page
  in the web UI; today there is a repository's own list, `lr server fixes` and
  `lr server remediation`.
- **A change of parameters** in a policy does not yet update an open pull request; a new
  version of the recipe does.
- Moves are delivered as a deletion and an addition.
