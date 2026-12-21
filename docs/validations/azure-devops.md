# Azure DevOps — reading and writing a real project

**Status: passed, on dev.azure.com, 2026-12-21, with what is named under
[Not tried](#not-tried) left open.** This is the record for AX6, AX7 and AX8 of the
[Azure DevOps task list](../old/azure-devops-tasks.md), and it settles the questions AU1 to
AU10 of that list as far as one organization of one person can.

It ran against a project in an organization of the project owner's, kept for tests, with two
personal access tokens of the same account: one that reads, one that also writes. Sixteen
repositories were made there through the service's own API for the purpose, with policies
made to differ. What ran was the server itself — every role in one process, its settings read
from the environment as an installation's are — and the provider on its own where a single
answer was wanted.

## Reading (AX6)

**The inventory.** The project lists 19 repositories and the provider lists 19: 17 that are
evaluated, one that has no commit (`empty`) and one that is switched off (`disabled`), each
out of scope with its reason. One request lists them all, one reads every policy of the
project, and one for each repository reads the head of its default branch: the list does not
carry it (AU3). A repository of a single fetch is the one the list gave, field for field.

**The settings.** Twelve repositories were given policies that differ: none; one reviewer;
two reviewers and a required status; squash alone; merge commits alone; a policy that advises
and does not block; a policy that is switched off; a policy on every branch by prefix; a
policy on "the default branch" and not on a name; a policy on another branch; comments to be
resolved and work items to be linked; rebase with squash, and two statuses. What the provider
normalized was compared with what was configured, written down by hand beforehand: twelve of
twelve. A policy that does not block, one that is switched off and one that is on another
branch protect nothing, and are read so.

> The comparison is with the configuration as it was sent to the service, not with the
> project's pages read by eye.

**The content.** A commit holding an executable, a symbolic link, a file in LFS and a
submodule was fetched and compared with a `git` checkout of it: nine files, the same bytes,
the same modes, the link a link. Two things are not what a checkout holds, and both are the
service's doing (AU4):

- **A file in LFS is its pointer.** The archive carries the pointer, as it is stored in the
  repository; the object behind it is not fetched. A recipe that reads such a file reads
  three lines of text. GitHub's archive holds the pointer too, unless the repository is set
  otherwise.
- **A submodule is an empty directory**, as it is in an archive anywhere.

The archive is a zip with no modes in it, so the modes come from the tree of the commit: a
download is three requests — the commit, its tree, the archive.

**The directory.** The teams of the project and their members, as the service lists them. The
organization has one person in it, so this showed that the requests are right and little
about their number (AU7).

**Names** (AU9). The service refuses a repository name that holds `/`, `\`, `#`, `%`, `?` or
`:`, or that ends in a dot, and allows spaces. A name may end in `.git`, literally: two of
the project's own do. `<project>/<repository>` is therefore never ambiguous, and a URL of
`…/_git/name.git` is tried as written before it is tried without the ending.

## The cost (AX7)

A full run of the 17 repositories with fourteen recipes — 238 pairs — took 13 seconds from
nothing, four at a time:

| Stage | Requests | |
|---|---|---|
| Inventory | 21 | the list, the policies, 17 heads, the teams, their members |
| Content | 51 | 17 downloads of three requests each |
| **The run** | **72** | about one a repository for the inventory and three for its content |

A request took 90 ms at the median and 110 ms at the 95th percentile.

**What the service's headers said: nothing.** Its limit is counted in units of its own that it
does not show until a caller comes near it, and no response carried a limit header or a
delay — not in the run, and not when the same small repository was downloaded 1,500 times in
a row, eight at a time: 4,503 requests in 56 seconds, every one answered `200`. So whether the
service delays or refuses once over its limit (AU8) was not seen; the client answers both, a
delay by waiting and a refusal by holding the connection back, and both are tested against
the stand-in.

**The budget.** With no limit in sight to size it against, the default is set under what was
seen to pass unremarked, by a wide margin: `LR_AZURE_DEVOPS_REQUESTS_PER_MINUTE` is **600**,
an eighth of the rate above — 200 repositories a minute, a project of two thousand in ten
minutes. An installation that is told to wait by the service has the number to lower; one
whose runs are held back by the pace and never by the service has it to raise.

## Writing (AX8)

With the token that writes, in four repositories, through the server: a fix was asked for in
each, runs were made, and people's actions were done through the service's API.

| What | Outcome |
|---|---|
| A fix | A pull request from `lanterna-rubra/<recipe>` to the default branch: one push, one pull request, its labels. The file on the branch is, to the byte, what the fix made. The text carries the engine's footer and fits the 4,000 characters the service allows. |
| A fix that edits an executable | The file is still executable (AU2). |
| A second run | Reads the four, changes nothing, opens no other. |
| A new version of the recipe | The pull request is updated in place: the same number, the branch at a new commit on the same base, no second branch left behind. A branch cannot be moved to a commit that is not its descendant by a push, so the commit is made on a ref beside it and the branch moved there in one update that names where it was (AU1). |
| Merged | The fix ends as merged, and the recipe passes in the run that learns of it. |
| Abandoned with the engine's own account | Not counted as a refusal. |
| The fix switched off in the policy | The engine says why in a comment, abandons the pull request and deletes its branch. |
| At the end | No pull request of the engine open, and no branch of it in any of the four. |

**A deleted branch does not close its pull request.** On GitHub it does, and that is how a
refusal by deleting the branch is learned of. At Azure DevOps the pull request stays active,
with nothing behind it, and says so nowhere in itself. The provider now asks, for every pull
request the engine holds open, whether its branch is there — one small request each — and the
engine takes a missing branch for the refusal it is: it says so in the pull request, abandons
it, and proposes nothing there again until the time a refusal buys has passed. This was found
in the trial, fixed, and tried again.

**Smaller findings.**

- Who abandoned a pull request is not in the pull request. It is in the thread the service
  writes for the change of status, and is read from there.
- The labels of a pull request are in the list of pull requests and at their own address,
  and not in the pull request fetched by itself. Putting on a label that is already on
  changes nothing.
- A pull request can be listed by who opened it, across the project, with all that is
  needed (AU5): one request for all the engine holds open, and one more for each of those
  that is no longer among them.
- Whether a branch may be force-pushed or deleted is a permission of whoever asks, not a
  setting of the branch (AU6): the two settings are absent at this provider.
- The token that reads is refused every write tried with it — a push, a comment, a label,
  abandoning, deleting a branch — with `401`. A worker is handed that token.

## Not tried

- **Closed by another account.** Both tokens are one account's, and it is the only one in
  the organization. That a pull request abandoned by somebody else counts as declined is
  shown against the stand-in alone. It follows that the tokens should be an account's that
  no person works as: a person who abandons a pull request with the engine's own account is
  taken for the engine.
- **The least scopes** (AU10). The two tokens were made broad: one with every scope, one
  that reads everything. Which narrow scopes suffice was not shown. The engine is built not
  to need more than it is given: a token whose scope does not write code is found out by a
  request that changes nothing, and where a token may not ask what its account is permitted,
  that question is skipped and a delivery says what was refused.
- **The service over its limit** (AU8), as said above.
- **A large project.** Seventeen small repositories say what a request costs, not what
  thousands do to the service's own counting, nor how large an archive it will make.
- **A service principal.** The organization of the trial is connected to no directory of
  Microsoft Entra ID, and an organization that is not cannot take one. That the directory
  gives the application a token, and that the service takes it for the application's, is
  shown against a stand-in for both and nowhere else.
