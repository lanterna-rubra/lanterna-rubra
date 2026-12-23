# Upgrading

How to move an installation to a new version, what the move from a version without
policies and scores — 0.1 — to one with them does to what is already stored, and what
[the move to 0.3](#to-03) and the ones after it change.

## The steps

1. **Back up the database**, as any PostgreSQL database. Migrations only go forward: the way
   back from an upgrade is the backup.
2. **Stop the processes.** A run in progress is left as it is.
3. **Run `lanterna-rubra migrate`** with the new version. It brings the schema up to date, and
   then does once whatever the new version needs done to the data that is there — see below.
   It can be run again at any time; what is done is not done twice.
4. **Start the new version.** A run that was in progress continues from the stage it was in;
   jobs that were being evaluated are evaluated again.

With the Compose files this is `docker compose pull && docker compose up -d`: in
`compose.roles.yml` a `migrate` service runs first and the others wait for it to finish; in
`compose.yml` the one process — the `all` role — does the migration itself when it starts,
before it serves or runs anything.

A process other than `all` and `migrate` refuses to start against a database whose schema is
behind, and says so.

After any upgrade, every result is evaluated again by the next run: the version of the engine
is part of every recipe's digest, so that a change in the engine can never leave a stale
result standing. The first night after an upgrade is therefore a full night.

## From a version without policies and scores

### What stays as it was

- **Every result and its history.** Nothing is evaluated by the migration, and nothing is
  removed.
- **A control repo without a `policies/` folder is evaluated exactly as before**: every recipe
  on every repository in scope. What is new is that each result now also counts — every
  recipe is treated as *enforced*, weighted by its severity — so the installation has scores
  from the first moment without anyone writing a policy. The first policy file changes that:
  from then on only what policies apply is evaluated
  ([Policies, exemptions and scores](policies.md#a-control-repo-without-policies)).
- **The tokens of `LR_API_TOKENS`** and everything that uses them.

### The history is derived

The earlier version recorded every change of every result. From that record, `migrate`
derives what the new version would have stored had it been running all along:

- **a finding for every stretch of time a recipe failed on a repository** — opened when the
  failure began, closed when it ended and with the reason it ended, marked as a regression
  when the same thing had been fixed before;
- **a score for every repository on every day** since the installation's first result;
- **the daily figures of every group and every recipe** for the same days.

So the trends in the web UI start at the installation's first run, not at the upgrade, and a
failure that is three months old is shown as three months old.

**What this history is not.** The record says what each result was and when. It does not say
what else was true at the time, and there the derivation uses what is true today:

- A repository's **attributes** — its team, its tier — are today's. A repository that moved
  from one team to another is counted under its present team on every past day.
- A recipe's **severity**, and the **scoring rules**, are today's. A past day's score is what
  that day's results would score now.
- A repository that **left the scope without being deleted** — it was archived, or excluded by
  the configuration — is counted, with its last results, until the day of the upgrade. One
  that was deleted is counted until the day it was deleted.
- Evaluations that ended in `error` or `blocked` neither open nor close a finding; the
  failure before them is taken to have continued.

Days after the upgrade are not derived: they are written by the runs, with what is true on
each day.

### How long it takes, and what if it is interrupted

The time follows the number of repositories multiplied by the number of days of history.
`migrate` logs its progress (`history back-fill`), at most every five seconds, and ends with a
line that says how many repositories, findings and days it derived.

Measured on a laptop, against an installation of 10,000 repositories and 200 recipes with 34
days of history: 18 seconds, for 553,000 findings and 330,000 daily scores
([the record](validations/m2-scale.md#deriving-the-history-at-upgrade-upg2)). By that rate a
year of history at that size takes three to four minutes — an extrapolation, not a
measurement. An installation of a few hundred repositories is done in a second or two.

The work is stored piece by piece, each piece together with a note of where the work stands.
`migrate` can be stopped at any moment — or fail, or lose its database connection — and the
next `migrate` continues from the last piece that was stored. An installation that was started
with the new version before `migrate` had finished deriving is not harmed either: whatever the
runs wrote themselves is left alone, and the derivation fills in only the days before them.

### What else is new

- **Sign-in.** The server's address now shows a web UI, behind a sign-in page. An API token
  gets in from the first moment; sign-in through GitHub is set up when wanted
  ([Signing in](sign-in.md)).
- **What a full run stores.** A full run no longer writes an evaluation record for a result it
  finds as it was stored — it marks the result as verified. The database stops growing by the
  size of the whole estate with every full run ([Storage](operations.md#storage)).
- **Settings.** Nothing that was set has to change. New and optional: `LR_PUBLIC_URL` and the
  `LR_SIGNIN_…` settings for sign-in, `LR_SESSION_…` for how long a session lasts, `LR_BADGES`
  for score badges ([Configuration](configuration.md)).

## To a version with fixes

`migrate` adds what fixes need — the record of each fix, what findings know about them, the
operator's switch, campaigns and previews — and changes nothing that is stored. Nothing is
derived, so it takes no time to speak of.

**Nothing is written to any repository after the upgrade.** A connection is read-only until
`lanterna-rubra.yml` says `mode: read-write`, the App was granted the permissions, and a
`remediator` is running; a run's `remediate` stage does nothing until then and says so
([Fixes](fixes.md#from-a-read-only-installation-to-the-first-pull-request)).

- **The `all` role now includes the remediator.** In a deployment by roles it is a process of
  its own, and only it needs credentials that can write.
- **`fix.mode: auto` in a policy is acted on** — from the first night on which the connection
  can be written to, and not before. A policy may have said `auto` for a long time without
  consequence. Before declaring a connection `read-write`, run `lr server remediation`: it
  says how many pull requests would be opened by themselves were the connection read-write.
  Set those entries to `manual` first if that is not what you want, or begin with
  `remediation.dryRun: true` ([Fixes](fixes.md#from-a-read-only-installation-to-the-first-pull-request)).
- **API tokens** made before the upgrade keep the permissions they were made with. Reading
  fixes, asking for one, pausing, managing campaigns and starting a preview are permissions of
  their own — `fixes:read`, `fix:propose`, `remediation:control`, `campaigns:manage`,
  `preview:run` — so an older token can do none of it until a new one is made.
- **A run has seven stages** instead of six; `health.remediation` is new. Two kinds of run are
  new: `campaign` and `preview`.
- **In a deployment by roles,** add the `remediator` — [`compose.roles.yml`](../deploy/compose/compose.roles.yml)
  has it. Without one, nothing is written.

## To 0.3

`migrate` adds the tables of campaigns and previews and changes nothing that is stored.
Nothing is derived. Read these four before starting the new version; the first two change
what an installation does without anyone having asked.

- **Recipes run at the `process` isolation level unless told otherwise.** Until 0.3 a worker
  that was not given `LR_ISOLATION` used the operating system's sandbox, and refused to start
  where it could not. From 0.3 it uses a separate process without credentials, and the
  sandbox is something an installation asks for ([isolation levels](operations.md#isolation-levels)).
  The Compose files always set `process`, so a Compose deployment that never touched
  `LR_ISOLATION` runs as before. **An installation that relied on the default to get the
  sandbox** — the executable on a machine of its own, say — must now set
  `LR_ISOLATION=sandbox` on its workers. To be told rather than to remember, put
  `execution.isolation: sandbox` in `lanterna-rubra.yml`: a worker at `process` then refuses
  its jobs, and the results say why.
- **`fix.mode: auto` and campaigns open pull requests.** 0.2 recorded `auto` and opened
  nothing by itself. From 0.3, on a connection that can be written to, every nightly run opens
  pull requests for the recipes a policy sets to `auto` — within
  [the limits](fixes.md#limits), from the first night after the upgrade. Before upgrading an
  installation that has a `read-write` connection, run `lr server remediation`: it says how
  many pull requests would be opened. Set those entries to `manual` first if that is not what
  you want, or upgrade with `remediation.dryRun: true`
  ([Fixes](fixes.md#from-a-read-only-installation-to-the-first-pull-request)). An installation
  whose connections are read-only opens nothing, as before.
- **API tokens** made before the upgrade cannot manage campaigns or start a preview:
  `campaigns:manage` and `preview:run` are permissions of their own. Make a new token for
  whoever needs them.
- **Two kinds of run are new**, `campaign` and `preview`, and a run's `health.remediation`
  says more. Anything that reads runs through the API and switches on their kind should know
  them.

Nothing else needs doing. Also new, for whoever wants them:

- **A worker waits for its scheduler.** A scheduler that is restarted or replaced in the
  middle of a run no longer costs a repository one of its attempts.
- **Kubernetes.** [`deploy/kubernetes`](../deploy/kubernetes) holds the deployment by roles as
  manifests ([Kubernetes](operations.md#kubernetes)).
- **`lr preview`** asks the server what a change to the control repo would do, before it is
  merged ([Reference](reference.md)).

## To 0.9

Nothing is migrated. Two things may need doing before the upgrade: one in the control repo,
and one in the environment of an installation that still sets a variable that moved in 0.8.

**The packages of the community library are needed at 0.3.2**, the first of them that names
0.9. A package of 0.3.1 says it was written for versions before 0.9, and a catalog that holds
one is refused: the run ends in its first stage with the message `lr validate` gives, and the
results of the previous run stay in place.

A control repo that names `^0.3.0` or `^0.3.1` already allows 0.3.2; what holds it back is the
lockfile. Update it, and commit it:

```console
$ bun update @lanterna-rubra/recipes-contents @lanterna-rubra/recipes-docs @lanterna-rubra/recipes-ownership @lanterna-rubra/recipes-settings
```

Nothing changes in 0.3.2 but the versions it names, and it works with 0.5 to 0.8 as well: the
control repo can be changed before the installation is upgraded. A package of recipes of your
own needs the same only if the range of `@lanterna-rubra/sdk` it names stops before 0.9.

**The nine variables whose settings moved into the control repo in 0.8 are no longer read,
and a process that is given one does not start.** 0.8 said this would come with 1.0; it comes
now. Before upgrading, an installation that still sets any of them moves it, as
[the notes of 0.8](#to-08) describe — the field written in `lanterna-rubra.yml`, a run that
reads it, and then the variable taken out:

| Variable | Field of `lanterna-rubra.yml` | Where it may still be set |
|---|---|---|
| `LR_SIGNIN_USERS` | `access.signIn.users` | `.env` of Docker Compose; the ConfigMap of the Kubernetes files; `signIn.users` of the chart |
| `LR_SIGNIN_ORG_MEMBERS` | `access.signIn.organizationMembers` | `signIn.organizationMembers` of the chart |
| `LR_SESSION_IDLE_MINUTES` | `access.session.idleMinutes` | `signIn.sessionIdleMinutes` of the chart |
| `LR_SESSION_MAX_HOURS` | `access.session.maxHours` | `signIn.sessionMaxHours` of the chart |
| `LR_BADGES` | `access.badges` | `.env` of Docker Compose; the ConfigMap of the Kubernetes files; `badges` of the chart |
| `LR_PROVIDER_POINTS_PER_MINUTE` | `pacePerMinute` of each connection at GitHub | `scheduler.providerPointsPerMinute` of the chart |
| `LR_AZURE_DEVOPS_REQUESTS_PER_MINUTE` | `pacePerMinute` of each connection at Azure DevOps | `azureDevOps.requestsPerMinute` of the chart |
| `LR_WRITE_REQUESTS_PER_MINUTE` | `remediation.requestsPerMinute` | `remediator.writeRequestsPerMinute` of the chart |
| `LR_WRITE_REQUESTS_PER_HOUR` | `remediation.requestsPerHour` | `remediator.writeRequestsPerHour` of the chart |

And any of them given another way — `extraEnv` of the chart, a patch of your own, an
environment you wrote. A process of 0.8 names each one it is given when it starts: an
installation whose logs have no such warning has nothing to move.

What happens to one that is left:

- **A process** lists it with the problems of its settings — `LR_BADGES: no longer read. This
  setting is access.badges in the control repo's lanterna-rubra.yml` — and exits. A variable
  that is set and empty is not given, and stops nothing.
- **The chart** refuses the values above before anything is installed or upgraded.
- **Docker Compose** stops on an `.env` that still sets `LR_SIGNIN_USERS` or `LR_BADGES`, the
  two the Compose files used to pass on, and says which.
- **The Kubernetes files** no longer hand `LR_SIGNIN_USERS` and `LR_BADGES` of the ConfigMap
  to the API: a key that is still there is passed over, and can be taken out.

Where the file does not have a field, the default holds, as it did for a variable that was
not set: members of the connected organizations may sign in, a session lasts a week and half
a day without a request, badges are not served, a connection is read at 700 points a minute
at GitHub and 600 requests a minute at Azure DevOps, and at most 60 requests in a minute and
400 in an hour create content.

**A certificate authority of your own.** An installation on a network that inspects TLS, or
one that talks to a server with a certificate of its organization's own authority, can now be
given that authority in every form of deployment: see
[a certificate authority of your own](operations.md#a-certificate-authority-of-your-own).

One thing changes for a process that is already given `NODE_EXTRA_CA_CERTS`: **the file it
names is checked at start**. One that is not there, cannot be read or holds no certificate
used to be passed over without a word, and now stops the start with the reason. A request
that fails on a certificate that is not trusted is no longer tried again, and says what the
process needs.

**A token in place of an App, with Compose.** The Compose files take `LR_GITHUB_TOKEN` now,
[in place of an App](github-app.md#without-an-app), and no longer ask for `LR_GITHUB_APP_ID`
before they start: a server that is given neither says so itself. An `.env` that names an App
goes on as it was.

## To 0.8

`migrate` adds one column and changes nothing that is stored. One thing needs doing, and it is
in the control repo: **the packages of the community library are needed at 0.3.1**, the first
of them that names 0.8. A package of 0.3.0 says it was written for versions before 0.8, and a
catalog that holds one is refused: the run ends in its first stage with the message
`lr validate` gives, and the results of the previous run stay in place.

A control repo that names `^0.3.0` already allows 0.3.1; what holds it at 0.3.0 is the
lockfile. Update it, and commit it:

```console
$ bun update @lanterna-rubra/recipes-contents @lanterna-rubra/recipes-docs @lanterna-rubra/recipes-ownership @lanterna-rubra/recipes-settings
```

Nothing changes in 0.3.1 but the versions it names, and it works with 0.5 to 0.7 as well: the
control repo can be changed before the installation is upgraded. A package of recipes of your
own needs the same only if the range of `@lanterna-rubra/sdk` it names stops before 0.8.

Beyond that, an installation that is started as it was behaves as it did.

**Nine settings have moved from the environment into the control repo.** What an organization
decides — who may sign in, how long a session lasts, whether badges are served, and the paces
of reading and of writing — is now written in `lanterna-rubra.yml`, reviewed as the rest of
the control repo is, and applied by the run that reads it with no process started again.

| Variable | Field of `lanterna-rubra.yml` |
|---|---|
| `LR_SIGNIN_USERS` | `access.signIn.users` |
| `LR_SIGNIN_ORG_MEMBERS` | `access.signIn.organizationMembers` |
| `LR_SESSION_IDLE_MINUTES` | `access.session.idleMinutes` |
| `LR_SESSION_MAX_HOURS` | `access.session.maxHours` |
| `LR_BADGES` | `access.badges` |
| `LR_PROVIDER_POINTS_PER_MINUTE` | `pacePerMinute` of each connection at GitHub |
| `LR_AZURE_DEVOPS_REQUESTS_PER_MINUTE` | `pacePerMinute` of each connection at Azure DevOps |
| `LR_WRITE_REQUESTS_PER_MINUTE` | `remediation.requestsPerMinute` |
| `LR_WRITE_REQUESTS_PER_HOUR` | `remediation.requestsPerHour` |

Each variable is still read in 0.8: it holds where the file does not have its field, field by
field. A process that is given one says so when it starts — which field it became, and
whether the variable still decides anything. **From [0.9](#to-09) the variables are not read,
and a process that is given one does not start.** So move them now, in this order:

1. **Upgrade every process to 0.8 first.** An earlier version refuses a file with a field it
   does not know, and its run ends in the first stage.
2. **Write the fields in the control repo**, with the values the variables have, and merge.
   `lr validate` checks the file as the server will.
3. **Wait for a run** — the next night's, or one asked for. From it the file decides, and a
   variable that says something else is no longer listened to.
4. **Take the variables out** of the environment, the values file or the ConfigMap, and start
   the processes again. The warnings at start are gone.

Four things to know:

- **Who may merge into the control repo now decides who signs in.** Protect
  `lanterna-rubra.yml` with owners, as the policies are. A run that reads a changed `access`
  leaves an entry in the audit log, `access.changed`, with the commit and both values.
- **`LR_SIGNIN_USERS` was also how the first person signed in to a new installation**, before
  any run had read a member. The file is read by the first run, so before it nobody signs in
  through GitHub: an API token opens the first session.
- **A setting changed in the control repo is a commit to it**, and after any commit the next
  run evaluates every recipe written as code again
  ([what a change costs](policies.md#what-a-change-costs)). That was so before; there are
  now more reasons to commit. A change that should not wait for the night needs a run asked
  for, and that run is a longer one.
- **The chart no longer gives the API `LR_SIGNIN_ORG_MEMBERS` and `LR_BADGES` by itself.**
  Their values were `true` and `false`, the server's own defaults, and are now empty: an
  installation that never set them sees no difference, and one that set them still has them
  passed on. The same holds for `LR_BADGES` in the Compose and Kubernetes files.

## To 0.7

`migrate` adds one column and changes nothing that is stored. One thing needs doing, and it is
in the control repo: **the packages of the community library are needed at 0.3**, the first of
them that works with 0.7. A package of 0.2 says it was written for versions before 0.7, and a
catalog that holds one is refused: the run ends in its first stage with the message
`lr validate` gives, and the results of the previous run stay in place.

Move the library's packages the control repo names to 0.3, and commit `package.json` and the
lockfile:

```console
$ bun add @lanterna-rubra/recipes-contents@^0.3.0 @lanterna-rubra/recipes-docs@^0.3.0 @lanterna-rubra/recipes-ownership@^0.3.0 @lanterna-rubra/recipes-settings@^0.3.0
```

No id changes, and 0.3 of the library says it works with 0.6 as well: the control repo can be
changed before the installation is upgraded. A package of recipes of your own needs the same
only if the range of `@lanterna-rubra/sdk` it names stops before 0.7.

**What else is new.**

- **Azure DevOps is a second provider**, beside GitHub: a connection to one project of an
  organization, read with a personal access token or a service principal. An installation
  that has no such connection behaves as it did. [Azure DevOps](azure-devops.md) says how one
  is set up and what is different there.
- **In the API**, each connection in the answer of `/api/v1/remediation` says which
  `provider` it is at.

## To 0.6

`migrate` changes nothing that is stored. One thing needs doing, and it is in the control repo:
a package's recipes have new ids, and the packages of the community library are needed at 0.2.

**From 0.4, upgrade to 0.6.1 or later, not to 0.5.0 or 0.6.0.** Those two do not read the
configuration that 0.4 stored with every catalog version — it holds `catalog.standard`, which
is no longer a field — and their scheduler fails at every round with
`Unrecognized key: "standard"`: no run starts, and the pages of the API that resolve policies
answer with an error. Nothing is lost. An installation that is in that state is put right by
upgrading it to 0.6.1; nothing else needs doing.

### A package's recipes go by a namespace

In a catalog, the id of a package's recipe is now the package's **namespace**, a dot, and the
id the package wrote. The namespace is the last part of the package's name, without its scope
and a leading `recipes-`: the recipe `base-image-pinned` of `@acme/recipes-docker` is
`docker.base-image-pinned`.

The same holds for every recipe of every package, the library's or anybody's. The recipes of
the control repo itself keep their ids. `lr validate --format json` lists each recipe under the
id the catalog has for it.

**The packages of the community library are needed at 0.2**, the first of them that works with
0.6. There an id no longer begins with what its package is about, since the namespace says it.
Together the two changes come to one: in the id of a recipe of the library, the first dash
becomes a dot.

| Package | Until 0.5, with 0.1 of the package | Now, with 0.2 |
|---|---|---|
| `@lanterna-rubra/recipes-contents` | `contents-gitignore-exists` | `contents.gitignore-exists` |
| `@lanterna-rubra/recipes-docs` | `docs-readme-exists` | `docs.readme-exists` |
| `@lanterna-rubra/recipes-monorepo` | `monorepo-detected` | `monorepo.detected` |
| `@lanterna-rubra/recipes-ownership` | `ownership-codeowners-exists` | `ownership.codeowners-exists` |
| `@lanterna-rubra/recipes-settings` | `settings-has-description` | `settings.has-description` |

**What to change in the control repo:**

1. Move the library's packages it names to 0.2, and commit `package.json` and the lockfile:

   ```console
   $ bun add @lanterna-rubra/recipes-contents@^0.2.0 @lanterna-rubra/recipes-docs@^0.2.0 @lanterna-rubra/recipes-ownership@^0.2.0 @lanterna-rubra/recipes-settings@^0.2.0
   ```

2. Give a package's recipe its new id wherever one is written — for the library's, as in the
   table; for any other package, the namespace before the id it had:

   - in policies and in exemptions;
   - in the `dependsOn` of your own recipes that depend on a package's recipe, in what they
     pass to `ctx.dep`, and in the `deps` of their tests;
   - in whatever calls the API or `lr run --recipe` with such an id.

Then run `lr validate` with the new version of `lr`. A policy that still has an old id is an
error — it names a recipe that is not in the catalog — and an exemption that has one is a
warning.

**The change and the upgrade go together.** 0.5 does not read an id with a dot in it, and 0.6
does not know a package's recipe without one, so there is no control repo that both accept.
Prepare the change on a branch, check it with the new `lr`, and merge it when the installation
is upgraded. In between — a new control repo under the old version, or the old one under the
new — the build of the catalog fails, the run ends in its first stage with the message
`lr validate` gives, and the results of the previous run stay in place.

**What to expect.**

- **The new ids are new recipes.** Their results start with the first run after the change.
  The results and history of the old ids stay stored and are no longer added to; the recipes
  show as no longer active. A repository's score is computed from the new ids from then on.
  An exemption written for an old id does not carry over: write it for the new one.
- **Pull requests of the old ids are closed**, with a comment that says the recipe is no
  longer applied, as for any recipe that leaves the catalog. A fix of the same recipe under
  its new id is proposed anew, on a branch named for it: `lanterna-rubra/<namespace>--<id>`.
- **A recipe of your own no longer replaces a package's.** Until 0.5 a recipe of the control
  repo with the id of a package's recipe took its place, and `lr validate` remarked on it.
  They are now two recipes with two ids. To keep yours in place of the package's, leave the
  package's out — `exclude` in its entry under `catalog.packages` — and name yours in your
  policies ([Recipes from packages](configuration.md#recipes-from-packages)).
- **Two packages whose names give one namespace** fail the build until one of them is given
  another: `{ name: "recipes-node", as: plain-node }`. So does a package whose name gives none.
- **In the API**, a recipe id in a path, a query or a body may hold one dot.
  `lr validate --format json` has a new key, `namespace`, and the `package` of a recipe there
  says which namespace it has.

**If you publish a package of recipes**, nothing has to change: inside a package its recipes
keep the ids they were written with, in `dependsOn`, in `ctx.dep` and in tests. An id no
longer has to say what its package is about, since a catalog puts the namespace before it.
`lr validate` in the package says which namespace its name gives.

## To 0.5

`migrate` adds one column to the table of runs — where a run's trace is kept — and changes
nothing that is stored. One thing needs doing, and it is in the control repo: see
[The standard catalog is gone](#the-standard-catalog-is-gone) before you upgrade. One thing is
worth a look there as well:
[recipes have no network of their own on Linux](#recipes-have-no-network-of-their-own-on-linux).

### The standard catalog is gone

`lr` and the server no longer carry recipes of their own. The fourteen that came with the
product live on in the [community library](https://github.com/lanterna-rubra/recipes), as
recipes of four packages, under new ids. A control repo that relied on them names those
packages and uses the new ids. Nothing converts this for you.

**Change the control repo first, while the installation is still on 0.4.** What follows is
valid on both versions — 0.4 reads packages of recipes too — so the upgrade itself then changes
nothing more. To compare before you switch, a policy on 0.4 can name the new ids as `advisory`
beside the old ones for a night.

**What to change in the control repo:**

1. Add the packages at 0.1, and commit `package.json` and the lockfile. The ids below are
   those of 0.1, which works with 0.4 and 0.5; 0.2 of these packages is for 0.5 and later, and
   names its recipes differently ([To 0.6](#to-06)):

   ```console
   $ bun add @lanterna-rubra/recipes-contents@^0.1.0 @lanterna-rubra/recipes-docs@^0.1.0 @lanterna-rubra/recipes-ownership@^0.1.0 @lanterna-rubra/recipes-settings@^0.1.0
   ```

2. Name them in `lanterna-rubra.yml`, and remove `catalog.standard` if it is there — the new
   version refuses a file that still has it, with a message that says so:

   ```yaml
   catalog:
     packages:
       - "@lanterna-rubra/recipes-contents"
       - "@lanterna-rubra/recipes-docs"
       - "@lanterna-rubra/recipes-ownership"
       - "@lanterna-rubra/recipes-settings"
   ```

3. Replace the ids wherever they are written: in policies, in exemptions, in the `dependsOn`
   of your own recipes, and in the `deps` of their tests.

   | Until 0.4 | Now | Package |
   |---|---|---|
   | `ci-workflow-exists` | `contents-ci-pipeline-exists` | `@lanterna-rubra/recipes-contents` |
   | `gitignore-exists` | `contents-gitignore-exists` | `@lanterna-rubra/recipes-contents` |
   | `no-large-binaries` | `contents-no-large-files` | `@lanterna-rubra/recipes-contents` |
   | `license-exists` | `docs-license-exists` | `@lanterna-rubra/recipes-docs` |
   | `readme-exists` | `docs-readme-exists` | `@lanterna-rubra/recipes-docs` |
   | `security-policy-exists` | `docs-security-policy-exists` | `@lanterna-rubra/recipes-docs` |
   | `codeowners-exists` | `ownership-codeowners-exists` | `@lanterna-rubra/recipes-ownership` |
   | `codeowners-members-valid` | `ownership-codeowners-owners-exist` | `@lanterna-rubra/recipes-ownership` |
   | `codeowners-syntax-valid` | `ownership-codeowners-syntax-valid` | `@lanterna-rubra/recipes-ownership` |
   | `default-branch-name` | `settings-default-branch-name` | `@lanterna-rubra/recipes-settings` |
   | `default-branch-protected` | `settings-default-branch-protected` | `@lanterna-rubra/recipes-settings` |
   | `default-branch-requires-review` | `settings-default-branch-requires-review` | `@lanterna-rubra/recipes-settings` |
   | `repo-has-description` | `settings-has-description` | `@lanterna-rubra/recipes-settings` |
   | `recently-active` | `settings-recently-active` | `@lanterna-rubra/recipes-settings` |

4. **If the control repo has no policies, write one.** Without policies every recipe of the
   control repo's own is enforced everywhere, and until 0.4 so was the standard catalog. A
   package's recipe is evaluated only where a policy names it — so a control repo without
   policies would evaluate none of the fourteen. `lr policy new <name> --recipe <id> …`
   writes a policy; mind that with the first policy file, a recipe of your own that no policy
   mentions is no longer evaluated either ([Policies](policies.md#a-control-repo-without-policies)).

5. Run `bun install` and, with the new version of `lr`, `lr validate`. It names what is left:
   a policy that still has an old id is an error — it names a recipe that is not in the
   catalog — and an exemption that has one is a warning.

**What to expect.**

- **The server needs the registry.** It installs the packages from the registry the lockfile
  points to, with `NPM_CONFIG_REGISTRY` and the proxy variables of its environment. An
  installation without a way out needs a registry of its own that has them.
- **The new ids are new recipes.** Their results start with the first run after the change.
  The results and history of the old ids stay stored and are no longer added to; the
  recipes show as no longer active. A repository's score is computed from the new ids from
  then on. An exemption written for an old id does not carry over: write it for the new one.
- **The counterparts are not copies.** Each checks what its predecessor checked, and some
  check more: a README or a license is found in more places and under more names, for
  instance, so a repository may pass where it failed. Their parameters and their defaults
  are in each package's README.
- **An installation that is upgraded before its control repo is changed** stops evaluating
  until it is: a policy that names an old id, or a `catalog.standard` in the configuration,
  fails the build of the catalog, the run ends in its first stage with the message
  `lr validate` gives, and the results of the previous run stay in place. A control repo
  without policies builds, and evaluates only the recipes of its own.
- **In the API**, no active recipe has the `origin` or the `kind` `standard` any more; both
  values remain for recipes of catalog versions built before the upgrade.
- **`lr`**: `--no-standard` is gone, and `lr run` outside a control repo and a package of
  recipes is an error where it used to evaluate the standard catalog. A control repo made by
  `lr init` now starts with the four packages.
- **`@lanterna-rubra/standard-catalog`** is no longer published. Nothing but `lr` and the
  server ever used it.

New, for whoever wants it, and off until switched on:
[metrics](operations.md#metrics) for Prometheus, on a port of its own (`LR_METRICS_PORT`), and
[traces](operations.md#traces) of runs sent to an OpenTelemetry collector
(`OTEL_EXPORTER_OTLP_ENDPOINT`). An installation that sets neither behaves as it did: no port
is opened, nothing is counted, and nothing is sent anywhere. With traces on, log lines gain
`trace` and `span`. In the chart: `metrics.*` and `tracing.*`.

A worker that is asked to stop no longer waits for what it holds for as long as that takes:
after `LR_WORKER_STOP_SECONDS` — 90 by default, which fits the 120 seconds the manifests and
the chart give a worker's pod — it gives back what has not ended, with its attempt, and
another worker takes it. A deployment that gives a worker another time to stop in sets the
variable to some thirty seconds less; the chart does. A repository that takes longer than
that to evaluate is no longer finished by a worker that is going, and no longer loses an
attempt when the worker is killed for taking too long to go.

Also new, and off until switched on: the number of workers can
[follow the work there is](operations.md#scaling-workers), with KEDA and a Prometheus of the
cluster's — `worker.autoscaling.*` in the chart, a kustomize component beside the manifests.

### Recipes have no network of their own on Linux

On Linux a recipe process now gives up the network before it is handed a recipe, at the
`process` isolation level as it always was at `sandbox`: it can create no socket. Nothing is
to be set, and a worker says at start that it holds
([Operations](operations.md#isolation-levels)).

- **A recipe that uses `ctx.http` is not affected.** The worker makes its requests, to the
  hosts the recipe declares under `network`.
- **A recipe that opens a connection itself** — the global `fetch`, a client library, a
  database driver — fails with `EACCES` where it worked before, and its result is an error.
  Search your recipes for `fetch(` that is not `ctx.http.fetch(`, and for imports of client
  libraries. Change them to `ctx.http` and declare the host; nothing else reaches the network
  from a recipe.
- **`lr run` and `lr test` do not show it.** `lr` runs a recipe without these measures, so a
  recipe that opens a connection still works there. The first run on the server is where it
  shows.

## To 0.4

`migrate` adds to each catalog version where its recipes came from, and changes nothing that
is stored. Nothing needs doing.

**Bun 1.5.** The server is built on Bun 1.5, and `lr` is tested on it: on the machines where
recipes are written, `bun upgrade`. The image is some 60 MB larger than it was, which is the
size of the runtime.

**Fewer libraries.** What Bun 1.5 does itself is no longer brought along: the server answers
through Bun's own routes, and diffs are Bun's. The list of what the server is built on — its
SBOM — is shorter by two. One thing shows: a hunk of a single line is headed the way git heads
it, `@@ -0,0 +1 @@` where it was `@@ -0,0 +1,1 @@`, in `lr fix` and in the diff of a fix asked
of the API. Both forms are a unified diff, and whatever applies one reads the other. Diffs
stored before the upgrade stay as they were written.

New, for whoever wants it: a control repo can name
[packages of recipes](configuration.md#recipes-from-packages), and their recipes join its
catalog. In the API, a recipe's `origin` can now be `package`, and a recipe has a `package`.
`lr` works in a package's own repository, and `lr init --package` starts one. The JSON of
`lr validate` gains `kind` — `control-repo` or `package` — and, for each recipe, `package`.

`schedule.cron` is now checked by the parser that runs it. A value out of range — `61 * * * *`,
`0 24 * * *` — used to pass `lr validate` and stop the scheduler; it is now refused when the
configuration is read. Names (`MON`, `JAN`) and nicknames (`@daily`) are accepted.

**Recipes can be handed secrets.** A recipe declares `secrets: ["QUALITY_TOKEN"]` and asks for
the value with `ctx.secrets.get`; the workers are given it as `LR_SECRET_QUALITY_TOKEN`
([Operations](operations.md#secrets-for-recipes)). Nothing changes for an installation that
uses none. A token that was written in the control repo for want of this can now leave it. In
the API a recipe's manifest gains `secrets`; in the JSON of `lr run` a skipped recipe may have
the reason `secret_unavailable`, with `missingSecrets`.

**On Linux a recipe process can open no file and start no program**, at the `process` level
as at `sandbox`, and no process of the server's lets another of its user read its environment
([isolation levels](operations.md#isolation-levels)). A recipe that reads through `ctx` is
not affected. One that went around it — `readFileSync`, `Bun.spawn` — worked at `process`
until now and ends in an error from this version on. Look at the workers' log once after the
upgrade: a line at start says what recipe processes can reach on that node.

**The memory limit of recipes is enforced in the container image.** Until this version a
worker measured its recipe processes with the `ps` program, which the image does not have: in
a container, `execution.memoryLimitMb` stopped nothing. It is now read from the kernel. A
repository whose recipes together use more than the limit — 1024 MB unless the control repo
says otherwise — worked in a container until now and ends in errors that name the limit from
this version on. Raise the limit, or look at what the recipe holds.

**A package of recipes is held to the SDK versions it names**, from the first version that
has packages: one whose peer dependency on `@lanterna-rubra/sdk` leaves out the installation's
version fails the build of the catalog, and the catalog in use stays. Remember it at the next
upgrade of the server — `bun update` the packages the control repo names, and run
`lr validate`, before the server meets them.

**A release no longer carries executables.** Until 0.3 a release had `lanterna-rubra` for Linux
and `lr` for Linux, macOS and Windows attached to it. From 0.4 the server comes as its container
image and `lr` as its npm package — `bun add --global @lanterna-rubra/cli`, or `bunx`. An
installation that runs the downloaded server executable moves to the image, with
[Docker Compose](installation.md) or on [Kubernetes](operations.md#kubernetes), on the same
database; or builds the executable from the source, with `bun run build:server`.

A [Helm chart](operations.md#with-helm) deploys the server on Kubernetes, configured by values.
It reads the same Secret as the manifests of `deploy/kubernetes`, which stay as they are. An
installation made from the manifests is not taken over by the chart: its Deployments and
Services have other names, so install the chart beside it on the same database, then remove
the old ones.

The product says _standards_ where it said _hygiene_. Two things that others may read change
with it. The score badge is labelled `standards`: the picture changes by itself, and the
Markdown the UI offers for a README now has `standards` as its alternative text — a README
that already carries the badge keeps working as it is. And the two standard recipes of the
category `hygiene`, `gitignore-exists` and `no-large-binaries`, are now of the category
`contents`. The API gives the new name as those recipes' `category`, and a pull request for
one of them is labelled `contents` — where the repository has a label of that name — and no
longer `hygiene`.
