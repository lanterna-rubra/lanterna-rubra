# Settings in the control repo — an installation that is changed while it runs

**Status: passed, on a single-node cluster, 2026-12-22, with what is named under
[Not tried](#not-tried) left open.** This is the record for TE6 and
SE14 of the [task list](../old/settings-in-the-control-repo-tasks.md).

It ran on the project owner's cluster: a Kubernetes of one node, installed from the
Kubernetes files of this repository, with a pod for each of the scheduler, the API and the
remediator, workers that KEDA scales between none and four, and a PostgreSQL of its own. The
control repo is a repository at GitHub with four connections — one personal account and
three organizations, 144 repositories in scope. The installation had been running 0.6.1, and
was given three of the nine variables in its ConfigMap: one login in `LR_SIGNIN_USERS`,
`LR_SIGNIN_ORG_MEMBERS=false` and `LR_BADGES=true`.

The image was built from the branch of this work. Every figure below was read from the
installation itself: its API, its audit log, its logs and its database.

## The upgrade, with the variables as they were

- **The database** went from migration `0010` to `0012` when the first pod started, and kept
  what it held.
- **The API warned three times when it started**, once for each variable it was given, each
  naming the field: *"LR_BADGES is set. This setting is now access.badges in the control
  repo's lanterna-rubra.yml; the variable holds until the file has the field."* The scheduler
  and the remediator, which were given none of the nine, warned of nothing.
- **The variables held.** The badge of a repository was served without sign-in, as before.
- **A run that read a file without the new fields changed nothing**: it completed, the
  configuration it stored has `access` with nothing written, the audit log has no entry of
  it, and no connection has a pace of its own.

## The file against the variables

The control repo was then given, in one commit, what the variables did not say: nobody named
and members not admitted, **no badges**, one connection paced at 12 points a minute — two
repositories — and a pace of writing of 30 a minute and 200 an hour. A run was asked for.
Nothing was started again, and `LR_BADGES=true` was still in the environment of the API.

- **Badges.** After the run the API says badges are not served, and the address of the badge
  that answered `200` answers `404`.
- **The audit log** has one entry, `access.changed`, by `control repo`, about that run: the
  commit, the version, and the section as it was and as it is.
- **The pace of reading.** The connection's row holds 12, and the other three hold nothing.
  Its three repositories were finished 29 and 30 seconds apart, where in the run before the
  same three started and finished within seven seconds. A connection without the field went
  on as before: 134 repositories in 83 seconds.

## Back, and the variables taken out

A second commit said what the variables had said — one login, badges served — and took the
two paces out again.

- **Before the run** that read it the badge still answered `404`; **after it**, `200`. The
  audit log has a second entry, from the first state to this one.
- **The pace** of the connection is empty again, and its three repositories started together
  and were finished within nine seconds.
- **The API was started again with the variables still set.** It warned three times, and the
  warnings had changed: *"LR_BADGES is set, and not used: the control repo's
  lanterna-rubra.yml has access.badges, which holds."*
- **The variables were taken out** of the ConfigMap and the API started once more: no
  warning, and the badge is served — by the file alone.

## Signing in

The project's owner signed in by hand once the variables were gone, and found it working.
The audit log has that sign-in: the login the file names, admitted as a named login, by an
API that was given no `LR_SIGNIN_USERS`. It has no refused sign-in: a login the file keeps
out was not tried on the cluster.

## What it found

**Every commit to the control repo evaluated most of the estate again.** The run after each
of the two commits found the results of twelve of the catalog's twenty recipes stale —
1,445 of 2,160 results after the second — though nothing but `lanterna-rubra.yml` had
changed. The twelve are the recipes written as code; the eight that are documents kept their
digests.

The digest of a code recipe is a hash of its bundle, and the bundle names each module it
holds in a comment, by its path from where the server process runs. That path goes through
the folder the catalog is built in, which is given a new name at every build. Shown apart
from the cluster: one recipe file bundled from two folders gives two bundles of the same
length that differ in those lines alone.

So a change of a policy, an exemption, the scoring — or now of who signs in — costs an
evaluation of every such recipe everywhere. It is not of this work, which did not touch
digests; the specification said such a change evaluates nothing. **The project's owner
decided that this is how it should be**: a new catalog is taken as new code. The
specification and the guides say so since, under what a change costs, and nothing was
changed in the engine.

## Not tried

- **A login the file keeps out**, signing in. The tests hold it, against the fake provider.
- **Session times.** Neither the idle time nor the longest was changed.
- **The pace of writing.** The two numbers were stored with the version. Nothing was
  delivered while they were there, so nothing shows the remediator keeping to them.
- **A connection at Azure DevOps**, and a pace on the connection that holds most of the
  repositories.
- **An invalid file** pushed to a running installation.
- **The chart.** The installation is of the Kubernetes files. The chart's notes were
  rendered, not installed.
- **Several API processes**, and how long after a run each of them follows it. One was
  running, and it asks at most every five seconds.
