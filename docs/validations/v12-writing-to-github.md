# V12–V15 — Writing to GitHub as an App

**Status: passed, on github.com, 2026-12-17.** One experiment answered four questions of the
[M3 task list](../old/m3-tasks.md), so they are recorded together.

It ran against a public repository of the project owner's, named by them for the purpose, with
the project's own GitHub App after the owner had added *Contents: write* and *Pull requests:
write* and approved them on the installation. It created three branches and two pull requests,
closed the pull requests and deleted the branches. Nothing was written to a default branch.

## V14 — Narrow tokens

*Does a token minted for one repository with read permissions stay unable to write, now that
the App can?*

A request that would create a branch at a commit that does not exist tells the two cases apart
without creating anything: a token that may not write is refused before the request is looked
at; one that may is told that the commit does not exist.

| Token | Request | Answer |
|---|---|---|
| One repository, `contents: read` — what a worker gets | Create a branch | `403 Resource not accessible by integration` |
| the same | Create a tree; open a pull request | `403`, the same |
| One repository, `contents: write`, `pull_requests: write` | Create a branch | `422 Object does not exist` — allowed, and nothing to point at |
| the same | Create a branch in **another** repository of the same organization | `403 Resource not accessible by integration` |

**Outcome.** One App is enough (T3): what a token can do is decided when it is minted. The
worker's tokens, minted with `contents: read` since M1, cannot write whatever the App is
given, and a write token reaches the one repository it was minted for. A second App for
writing (WR5) stays an option for installations that want the key itself apart, not a
necessity.

**A workflow file** (T6). A commit that adds a file under `.github/workflows/` is refused
without the *Workflows* permission — by both APIs below, at the first request that carries the
file — with `403 Resource not accessible by integration` and nothing more. The answer does not
say that the workflow file is the reason. So the engine has to refuse such a change set
itself, by name, before it asks: otherwise the person reading the failure learns nothing.

**Labels.** A label that exists in the repository was put on a pull request with the *Pull
requests: write* permission alone. Whether a label that does not exist yet is created along
the way was **not tried**: it would have left a label behind that the App cannot remove.
DLV5 is therefore: apply the labels that exist, and do not create any.

## V12 — A commit made as the App

*Which API makes a commit that GitHub shows as verified and made by the App, from writes,
deletions and moves, on a given commit?*

Both of the candidates do.

| | Git Data API: a tree, a commit, a ref | GraphQL `createCommitOnBranch` |
|---|---|---|
| Shown as | **Verified**, by the App's bot user | **Verified**, by the App's bot user |
| Requests for one commit of 36 changes | 3 — whatever the number of files, since a tree takes content inline | 2 — the branch has to exist first, then the mutation |
| A new file, a change, a deletion | yes | yes |
| A move | yes: the old path removed, the new one given the same blob. GitHub shows it as renamed | as a deletion and an addition with the content sent again |
| A file's mode | set per file: a new executable file is possible | cannot be set; a changed file keeps the mode it had |
| The base | any commit: the tree is built on that commit's tree | the branch's head, which must first be put where the base is |
| The branch has moved meanwhile | moving the ref without `force` is refused: `422 Update is not a fast forward` | `STALE_DATA`: "Expected branch to point to … but it did not" |

A commit is verified **only when no author is given.** The same commit with an author and
e-mail of our own came back `unsigned`. So the engine names no author: the commit is the
App's.

**Outcome: the Git Data API** (DLV2). It builds on the exact commit a fix was verified on
(T7) without first moving a branch there, keeps and sets modes, sends a moved file's content
once, and its three requests are each repeatable: a tree and a commit with the same content
are the same objects, and a branch that already exists says so. Moving the engine's own branch
to a new commit is one request with `force`, which worked; the default branch's rules did not
apply to it.

**Not tried:** large files and change sets of thousands of files. The limits of FX3 start at
conservative figures — 100 files, 1 MB — and are an installation's to raise.

## V13 — What writing costs

- **A delivery is 4 to 6 requests:** tree, commit, branch, pull request; then labels, and a
  comment where there is one. An update of an open pull request is 3: tree, commit, move the
  branch.
- **Opening a pull request that is already open** is refused — `422 Validation Failed` — and
  the open one is found by its branch in one request. Two deliveries of the same fix cannot
  make two pull requests (W4).
- **Reading the state of many pull requests is one point per hundred.** A GraphQL query for a
  hundred pull requests by id — state, merged, whether it can be merged, the head of its
  branch, who closed it — cost 1 point of the 5,000 an hour. Two thousand open pull requests
  are 20 requests and 20 points a night (RCN1, W13).
- **Whether a pull request can be merged** was known at the first request after opening it.
  GitHub computes it in the background and may answer "not known yet"; the engine must treat
  that as "ask again", never as "no".
- **The limits on requests that create content** — GitHub documents them apart from the hourly
  budget — were not reached and so not observed: 23 writing requests in a minute or so went
  through. DLV7 paces by the documented figures until a run meets the limit and shows
  otherwise. **Open.**

## V15 — Who did it

*Can the engine tell a person's decision from its own, and a person's commit from a merge of
the base?*

- **Who closed a pull request** is in the issue's `closed_by`, and in the `ClosedEvent` of its
  timeline: the App's bot user for a pull request the engine closed, a user for one a person
  closed. Who merged is `merged_by`. The engine also knows what it closed itself — it records
  the intention before the request — so "closed, and not by us" needs both to agree.
- **Deleting the branch of an open pull request closes it**, and `closed_by` is then whoever
  deleted the branch. A person who deletes the branch has declined as surely as one who
  presses *Close*.
- **A branch brought up to date with its base** — GitHub's *Update branch*, here through the
  API — gets a merge commit whose parents are our commit and the base's head. The head of the
  branch is then no longer the commit the engine pushed. **But what the pull request changes
  is still exactly our change set**, and that is the rule (RCN4): *a branch is the engine's
  for as long as the pull request's changes are the change set it delivered.* It holds whoever
  pressed the button, and it does not hold the moment a person adds something of their own.
  Comparing the head with the last commit pushed is only the quick first test.

**Not tried:** a person pressing *Update branch* in the browser, and a person pushing a
commit. Both are covered by the rule above without depending on who the author is; the first
live pull request a person touches is the evidence.

## The engine itself, live (M3 W12)

2026-12-17, after delivery and reconciliation were built: the server's own code — scheduler,
worker, sandbox, remediator and API, on the machine it was built on, with the real App —
against the same repository, with a recipe that exists only for the test.

| Step | Observed |
|---|---|
| The mode | The remediator found the installation's permissions and the connection became read-write in effect, without a restart. |
| **Propose fix**, through the API | One pull request, opened by the App's bot on `lanterna-rubra/<recipe-id>`: four requests that change something — a tree, a commit, a ref, a pull request. The commit is **Verified** (`valid`), its one parent is the commit the fix was checked on, and the pull request changes exactly the files of the change set. No label: the repository has none of those names, and none was created. |
| A night on which nothing happened | The pull request was read; no request that changes anything was made. |
| A new version of the recipe | The same pull request, updated in place: a new verified commit on the same base, the branch moved, the body and its footer rewritten, one comment. Five requests. |
| An exemption for the recipe | Closed by the engine with a comment that says why, and its branch deleted. Three requests. The next night knows the closing was its own: the fix stays *obsolete*, not *declined*. |
| The whole | 67 requests to GitHub for five runs, the minting of tokens included; twelve of them change something. Nothing of the test is left open. |

The write side of the conformance suite — the one the stand-in for GitHub is held to — was
then pointed at the same repository and passed: a commit is exactly its change set on exactly
the base it was given, deletions and an executable file included; a branch that exists is not
made again and is moved only from where the caller knows it to be; a pull request is opened
once, found by its branch, its changed files are the blobs that were committed, existing
labels are put on and a missing one is not created; `mergeable` arrives after a moment; a
pull request closed by the App is reported as closed by ourselves.

**Not tried live:** a pull request closed by a person, and a person's commit on the branch.
Both are held by tests against the stand-in. The script waits for a person when asked to;
nobody was there. A repository rule that forbids the branch is modelled on GitHub's
documented answer and was not provoked live.

**Found by it:** a connection nothing was known about yet was only asked about a minute
later; it is now asked at once.

## What it left behind

Closed pull requests in that repository's history — two from the first measurements, one from
the engine's run and two from the conformance suite — which cannot be removed. Each started
the repository's own check workflow, as any pull request there does. No branch and no open
pull request is left.
