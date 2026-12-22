# Security policy

## Reporting a vulnerability

Report it privately, through the repository's
[private vulnerability reporting](https://github.com/lanterna-rubra/lanterna-rubra/security/advisories/new)
— the **Security** tab on GitHub, then **Report a vulnerability**. Please do not open a public
issue, discussion or pull request about it.

A report is most useful with:

- the version — `lr --version`, or the tag of the container image;
- how it is deployed: one process or by roles, and the isolation level;
- what an attacker has to begin with — a repository they can push to, a recipe, a session, nothing;
- the steps, and what they lead to.

## What happens next

- The report is acknowledged within seven days.
- You are told whether it is accepted as a vulnerability, and what is planned for it.
- The fix is released as a new version, and an advisory is published in this repository. You
  are credited in it unless you would rather not be.
- Please keep the report private until the fix is released. If ninety days pass without one,
  you are free to publish.

There is no bounty.

## Supported versions

Until version 1.0, fixes are made in the latest release alone.

| Version | Fixed |
|---|---|
| The latest release | Yes |
| Anything older | No — upgrade to the latest |

## Scope

Everything this repository releases: the server and its API and web UI, the `lr` command line,
the container image, the `@lanterna-rubra/*` packages, the standard catalog, and the workflows
that build and publish them.

Of particular interest:

- recipe code, or repository content, reaching a credential;
- repository content read or written outside the directory it was unpacked to;
- a fix delivered that was not verified, or delivered past one of the guardrails;
- an operation of the API carried out without the permission it requires;
- a person signed in, or a session kept, against what the control repo says of who may sign
  in and for how long;
- a credential or a session identifier in a result, a log or the database;
- text from a recipe acting on a pull request — mentioning people, closing issues.

What the documentation states as a limit is not a vulnerability, though a way to narrow it is
welcome as an issue:

- At the `process` isolation level on a system other than Linux, or on a kernel that does not
  let a process give up the network or the file system, code in the recipe process can open
  network connections, or read what the worker's operating-system user can read — and the
  worker says so when it starts.
- A recipe can send what it was handed to the hosts it declared.
- Under the access policy that ships, every signed-in person can do everything.
- Who may sign in, how long a session lasts and whether badges are served are written in the
  control repo, so whoever may merge into it decides them — as they already decide which
  repositories are written to. What protects that is the protection of the control repo's
  branch and its owners; a change is in the audit log with its commit.
- A recipe is the code of the organization that installed it. What an organization's own
  recipe does to that organization is its review's matter.

## The security model

What the engine trusts and what it does not, the threats it was designed against, where each
credential lives, and what each isolation level confines are in
[the specification, §12](docs/SPEC.md#12-security-model).

What a credential reaches differs by provider. On GitHub a worker is handed a token for one
repository that lasts an hour. Azure DevOps has no such token: a worker there is handed the
personal access token the installation reads with, which reaches whatever its account does.
[The guide](docs/azure-devops.md#what-a-token-reaches) says how to bound it.
