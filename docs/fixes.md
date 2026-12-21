# Fixes

A recipe may come with a fix: code, or a few declarative steps, that changes a repository so
that the recipe's check passes. On a server, a fix becomes **one pull request** — opened by the
installation's GitHub App, for people to review. Lanterna Rubra never merges anything.

A fix is never trusted. Before anything is sent, the engine applies the change to a copy of the
repository's content and runs the check again, and every check the recipe depends on. Only a
change after which all of them pass is delivered ([what is checked](#what-is-checked-before-anything-is-sent)).

- [Who asks for a fix](#who-asks-for-a-fix)
- [From a read-only installation to the first pull request](#from-a-read-only-installation-to-the-first-pull-request)
- [Asking for a fix](#asking-for-a-fix) · [When it cannot be asked for](#when-it-cannot-be-asked-for)
- [The pull request](#the-pull-request) · [What happens to it afterwards](#what-happens-to-it-afterwards)
- [Auto mode](#auto-mode) · [When people keep saying no](#when-people-keep-saying-no)
- [Campaigns](#campaigns) · [From a first fix to a first campaign](#from-a-first-fix-to-a-first-campaign)
- [What the figures say](#what-the-figures-say)
- [Stopping everything](#stopping-everything) · [Limits](#limits)
- [Who can write](#who-can-write) · [What it never does](#what-it-never-does) ·
  [What is not built](#what-is-not-built)

To write a fix, see [the reference](reference.md#fixes). To try a recipe on the whole estate
before it counts, see [Rolling out a standard](policies.md#rolling-out-a-standard).

## Who asks for a fix

- **A person**, for one failing recipe in one repository — in the web UI, with
  `lr server fix`, or through the [API](api.md) — and gets a pull request, or only the change
  as a diff ([Asking for a fix](#asking-for-a-fix)).
- **A policy.** Where a [policy](policies.md) says `fix.mode: auto` for a recipe, every nightly
  run opens pull requests for repositories that fail it, within limits
  ([Auto mode](#auto-mode)).
- **A campaign.** An operator rolls the fix of one recipe out to the repositories a selector
  covers, so many in every run ([Campaigns](#campaigns)).

Whoever asked, it is the same fix, checked the same way and delivered as the same pull
request, and in every run the server reads the pull requests it opened and follows what people
did with them.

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

**Policies that already say `auto`.** A policy could say `fix.mode: auto` before the engine
acted on it. From the first night on which a connection can be written to, it is acted on. So
before making a connection read-write, look at what that night would open:
`lr server remediation` and the **Remediation** page say it while the installation is still
read-only — how many pull requests would be opened by themselves, were the connection
read-write — and, once it is, which repositories the next run takes first and what each limit
holds back. Set the policy to `manual` first if the answer is not what you want, or begin in
dry-run mode, in which the night generates them and delivers nothing.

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
| Branch | `lanterna-rubra/<recipe-id>`; for a package's recipe, `lanterna-rubra/<namespace>--<id>`. One branch and at most one open pull request per recipe and repository. |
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

## Auto mode

A policy entry says how the fix of a recipe is used where the policy applies:

| `fix.mode` | |
|---|---|
| `manual` — the default | A person may ask for the fix. Nothing is opened by itself. |
| `auto` | Every nightly run opens pull requests for repositories that fail the recipe. A person may ask as well. |
| `disabled` | Nobody can ask, no campaign covers the recipe there, and a pull request that is open for it is closed. |

**Who gets one.** A nightly run — `incremental` or `full` — opens a pull request for a
repository and a recipe when all of this holds: the recipe fails there and is not exempt; its
fix mode is `auto`, or an active campaign covers the pair; the connection can be written to; no
fix for the pair is under way and none of its pull requests is open; no cool-down runs after a
declined one; and the last attempt did not already show that another would do no better. A fix
that was rejected is not tried again until the repository's head or the recipe changes, and a
pull request that was merged without making the check pass is not followed by a second one.

**In which order.** By severity, critical first; enforced before advisory; the oldest finding
first; then by name. The order is the same every time, so it can be said beforehand:
`lr server remediation` and the **Remediation** page show what the next run would open and
what each limit would hold back.

**How many.** [The limits](#limits) of a run: `maxNewPerRun` in all, `maxNewPerRecipePerRun`
of one recipe, and `maxOpenPerRepository` open in one repository at a time. What does not fit
waits for the next run, in the same order. A pull request of an earlier night that is merged
or generated again tonight takes nothing from what tonight may open.

**A fix that does not hold is not tried everywhere.** A run tries the fix of a recipe on three
repositories before it asks for more. When all three are rejected — the check still fails
after the change, say — the run stops asking for that recipe and says so in its `remediate`
stage; the recipe's page counts the rejections. No other recipe is affected, and none of them
loses a place to it.

**Dry-run mode** holds here as everywhere: with `remediation.dryRun: true` the fixes a night
would open are generated, checked and kept as diffs, and no request that changes anything is
made.

### When people keep saying no

A recipe whose pull requests are closed without merging more often than
`remediation.declineThreshold` — of those decided in the last thirty days, once at least
`remediation.declineMinSample` were — has its auto mode **suspended**. The run that notices
says so, the Remediation page and the recipe's page show it with the figures, and the audit log
records it. Nothing else changes: pull requests that are open stay open, a person can still ask
for the fix, a campaign still covers it, and no other recipe is touched.

It opens pull requests by itself again when an operator says so — **Resume auto mode** on
either page, `lr server remediation resume --recipe <id> --reason "…"`, or
`POST /remediation/recipes/{id}/resume` — or when the recipe changes: a new version is another
fix. What was declined before is not counted against it a second time.

## Campaigns

A campaign rolls the fix of one recipe out to the repositories a selector covers, at a rate:
so many new pull requests in every run. The selector is the one a [policy](policies.md) has —
attributes that must all hold, and repositories left out by name. The recipe's fix mode does
not have to be `auto`: a campaign is how a fix is rolled out on purpose, once.

First ask what it would cover. Nothing is begun:

```console
$ lr server campaign start --recipe license-exists --rate 10 --attribute tier=1 --dry-run
A campaign for license-exists over tier=1 would cover 212 repositories.
  64 fail the recipe now; a pull request could be opened for 61 of them.
Nothing was begun.
```

Then begin it — with the same command without `--dry-run`, or on the recipe's page in the web
UI, which asks for the same things and shows the same figures before its button can be
pressed. It opens its first pull requests at once, in a run of its own kind, `campaign`, and
more in every nightly run, in [the order](#auto-mode) and within [the limits](#limits) of any
run. `lr server campaign show <id>` and the campaign's page say how far it is: covered,
opened, merged, declined, open, rejected, remaining — and the same day by day.

| | |
|---|---|
| **Pause**, **resume** | A paused campaign opens nothing; resumed, it goes on at once. |
| **Cancel** | It opens nothing more, for good. |
| **Complete** | The engine ends it when no repository it covers is left to open a pull request for: each has one, has passed, or has decided otherwise. A repository whose pull request was declined is not asked again by the campaign. |

None of these closes a pull request that is open, and each is in the audit log with who and
why. The recipes a campaign opened pull requests for are followed like any others, also after
it ended.

On an installation that cannot write, a campaign can be begun and waits; it opens nothing.

## From a first fix to a first campaign

1. Make the installation able to write, in dry-run mode
   ([above](#from-a-read-only-installation-to-the-first-pull-request)).
2. Ask for one fix, and read its diff: **Show the change first**, or
   `lr server fix <repository> <recipe> --preview`.
3. Turn dry-run mode off. Ask for the same fix again; review the pull request as its owners
   will see it — title, body, the commit marked *Verified* — and merge it. The next run closes
   the finding, and says that this pull request fixed it.
4. Ask what a campaign would cover (`--dry-run`), and begin it at a rate its reviewers can
   keep up with. Watch the first run's pull requests before the night opens more: a campaign
   can be paused at any time.
5. When the merge rate says the fix is wanted, set the recipe's `fix.mode` to `auto` in the
   policy, so that repositories that fail it later get the pull request without anybody
   asking.

## What the figures say

| Where | What |
|---|---|
| **Overview**, a group's page | Pull requests of ours over the period shown: opened, merged — and their share of those decided — declined, open now, findings fixed by one of them, and the mean time from opening to merging. From the snapshot of each day, per group. |
| **A recipe's page**, `GET /recipes/{id}/fixes` | What became of the recipe's fixes: opened, merged, declined, open, rejected; the merge rate; findings fixed by a pull request and fixed otherwise; whether its auto mode is suspended; its campaigns. |
| **Fixes** `/fixes`, `lr server fixes` | Every fix, by state, recipe and age — and the pull requests that have been open longest. |
| **Findings** | Whether a finding has a fix, the state of its fix, whether its pull request was declined and until when nothing is proposed again, and — once closed — which pull request fixed it. Filters: `fixAvailable`, `declined`. |
| **A run** | In `health.remediation`: what reading the open pull requests found, what the run opened by itself and for whom, and what each limit held back ([Operations](operations.md#remediation)). |

A pull request is merged or declined when a person decides; a day's figures are written by
the run of that day. Both are therefore counted on the day the engine learned of them.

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

All in the `remediation` section of [`lanterna-rubra.yml`](configuration.md), with their
defaults:

| Setting | Default | |
|---|---|---|
| `maxOpenPerRepository` | 3 | Open pull requests of ours in one repository, whoever asked. |
| `maxNewPerRun` | 50 | New pull requests one run opens by itself, for `auto` and campaigns together. |
| `maxNewPerRecipePerRun` | 20 | … of one recipe. |
| A campaign's rate | — | … for that campaign. |
| `declineCooldownDays` | 30 | After a pull request was closed without merging: how long nothing is proposed by itself for that finding. |
| `declineThreshold`, `declineMinSample` | 0.3, 10 | [When auto mode is suspended](#when-people-keep-saying-no) for a recipe. |
| `maxFiles`, `maxChangeSetMb`, `forbiddenPaths` | 100, 1, none | What one fix may change. |
| `dryRun`, `paused` | off | Deliver nothing; write nothing at all. |

A fix a person asks for is not counted against the limits of a run.

**Workflow files.** A fix may change files under `.github/workflows/` only where the connection
says `allowWorkflows: true` **and** the App was granted *Workflows: Read and write*. Otherwise
such a fix is rejected before anything is sent.

Requests that create content are paced per connection, under the limits GitHub documents for
them and apart from the pace of reading: 60 a minute and 400 an hour by default
(`LR_WRITE_REQUESTS_PER_MINUTE`, `LR_WRITE_REQUESTS_PER_HOUR`). A delivery is at least four of
them, so a run that opens fifty pull requests takes a few minutes for that alone.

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

## What is not built

- **Fixes that span repositories**, and pull requests that depend on one another: every fix is
  one pull request in one repository.
- **Reviewers and assignees.** A pull request is opened and labelled; who reviews it is the
  repository's own matter — its CODEOWNERS, its rules.
- **Scheduling by time of day or by team.** A campaign has a rate per run; a run is a night.
- Moves are delivered as a deletion and an addition.
