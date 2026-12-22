# Signing in

People reach the server's pages — [the web UI](ui.md) — and, through them, its API by signing in. There are two ways
in, and no passwords of the server's own:

- **GitHub** — with the GitHub App the server already reads through. Nobody has to be
  registered anywhere: who may sign in follows from the organizations the server is connected
  to.
- **An API token** — one of `LR_API_TOKENS`, typed into the sign-in page. It always works, and
  is how an installation is entered before GitHub sign-in is set up.

Automation does not sign in: it sends a token with each request
([API](api.md#conventions)) — best a token made for it, as described under
[Tokens for automation](#tokens-for-automation).

## Sign-in through GitHub

### On the App

On the page of the App ([GitHub App](github-app.md)), under **General**:

1. **Callback URL**: the address people reach the server at, followed by
   `/auth/github/callback` — for example `https://lanterna.example.com/auth/github/callback`.
   An App may have up to ten callback URLs; add `http://localhost:8080/auth/github/callback`
   to try it on your own machine. The address must match exactly, port included.
2. **Client secrets → Generate a new client secret.** It is shown once.
3. Note the **Client ID** at the top of the page. It is not the App ID.

Leave *Request user authorization (OAuth) during installation* unchecked, and add no
permissions: signing in asks GitHub one question — who is this — and that needs none.

### On the server

| Setting | Value |
|---|---|
| `LR_PUBLIC_URL` | The address people reach the server at, without a path: `https://lanterna.example.com`. |
| `LR_SIGNIN_GITHUB_CLIENT_ID` | The App's Client ID. |
| `LR_SIGNIN_GITHUB_CLIENT_SECRET_FILE` | The path of a file that holds the client secret. `LR_SIGNIN_GITHUB_CLIENT_SECRET` gives it directly. |

These belong to the process that serves the API — the `api` role, or `all`. They cannot read a
repository, and the App's private key stays with the scheduler as before.

### Who may sign in

- **The members of every connected organization**, as the nightly inventory reads them. Someone
  who joins the organization can sign in after the next run; someone who leaves cannot sign in
  again after it. A member's teams become the groups of their session, as
  `<organization>/<team>`.
- **The owner of a connected personal account.** A personal account has no members.
- **The logins named in the control repo**, under `access.signIn.users` of
  `lanterna-rubra.yml` — for people outside the organizations.

`access.signIn.organizationMembers: false` leaves only the named logins.

```yaml
access:
  signIn:
    organizationMembers: true
    users: [octocat, mona-lisa]
```

Who may sign in is decided in the control repo, by whoever may merge into it — protect the
file with owners, as the policies are. A change applies from the run that reads it, with
nothing restarted, and that run leaves an entry in the audit log (`access.changed`) with the
commit and both values. It is decided when a person signs in: taking a login out keeps it from
signing in again, and does not end a session that is open — that one lasts to its end.

Before an installation's first run nobody can sign in through GitHub: no organization is
connected yet, and no file was read. An API token opens the first session.

Until 1.0 the variables `LR_SIGNIN_USERS` and `LR_SIGNIN_ORG_MEMBERS` are still read, each
where the file does not have its field ([Configuration](configuration.md#settings-that-are-now-in-the-control-repo)).

Anyone else who completes GitHub's page is told that their account may not sign in here, and
the attempt is written to the audit log.

A person is identified by GitHub's numeric id of their account, so a renamed account is still
the same person. Whether someone *may sign in* is decided by login, when they sign in.

What a signed-in person may do is decided by the installation's access policy; without one,
everyone who may sign in may read everything and start runs
([permissions](api.md#permissions)).

### What happens, and what is kept

1. The browser is sent to GitHub with the App's client id, a random `state`, and a PKCE
   challenge. A short-lived cookie remembers the `state` and the PKCE verifier.
2. GitHub sends the browser back with a one-time code. The server accepts it only when the
   `state` matches what that browser was given — so an answer cannot be planted in someone
   else's browser — and exchanges it, with the client secret and the verifier, for a token of
   that user.
3. With that token the server asks GitHub who the user is, **revokes the token**, and forgets
   it. It is never stored and never logged, and is used for nothing else.
4. The server opens a session.

The first time, GitHub shows the person a page asking whether to let the App know who they
are. The App gains no access to anything of theirs by it.

## Sessions

A session is a row in the database and one cookie in the browser.

- The cookie cannot be read by scripts (`HttpOnly`), is not sent with requests that other sites
  make (`SameSite=Lax`), and — when `LR_PUBLIC_URL` is an `https` address — is sent only over
  HTTPS and bound to that exact host (`Secure`, `__Host-`).
- The database holds a hash of the cookie's value. Reading the database, or a backup of it,
  does not let anyone become a signed-in user.
- A session ends when it has not been used for `access.session.idleMinutes` (default: 720,
  half a day), at the latest `access.session.maxHours` after it began (default: 168, a week),
  and at sign-out. Both are fields of the control repo's `lanterna-rubra.yml`. A changed idle
  time holds for every session from its next request; a changed longest time, for sessions
  opened from then on.
- A session opened with an API token ends when that token is removed from `LR_API_TOKENS` or
  replaced — or, for a managed token, when it is revoked or expires.
- **A request that changes something** — starting a run, signing out — is accepted from a
  session only when the browser says it comes from the server's own pages (`Origin`, or
  `Sec-Fetch-Site: same-origin`). A page on another site cannot make a signed-in browser act.
  Requests that carry a token instead of a session are not subject to this: a browser never
  attaches a token by itself.

Sign-ins, refused sign-ins and sign-outs are written to the audit log, and a run that a person
starts carries their login and id.

Removing someone takes effect at their next sign-in. To end sessions at once, delete them:
`delete from session where login = '…'`, or all of them with `delete from session`.

## Tokens for automation

A script, a CI job or a dashboard that reads the API gets a token of its own, made on the
**API tokens** page of the web UI or with `POST /api/v1/tokens`:

```bash
curl -s -X POST "$LR_URL/api/v1/tokens" \
  -H "authorization: Bearer $LR_TOKEN" -H "content-type: application/json" \
  -d '{"name": "nightly-report", "permissions": ["results:read", "scores:read"], "expiresInDays": 90}'
```

- **It is shown once.** The answer to the request — and the page, right after the token is
  made — carries the token itself, which begins with `lr_`. The database keeps a hash of it
  and its last four characters; nobody can read it again, the server included.
- **It can do what it was given, and no more.** The permissions are chosen when it is made,
  from [the list of the API](api.md#permissions). Nobody can give a token a permission they
  do not have themselves, and no managed token can manage tokens.
- **It ends.** After the number of days it was given — a year at most — or when someone
  revokes it, on the same page or with `POST /api/v1/tokens/{id}/revoke`. A revoked token is
  refused from the next request on, and a browser session that was opened with it ends too.
- **It leaves a trace.** Making and revoking a token are in the audit log with who did it, and
  a run that a token starts carries the token's name and id. The list shows when each token
  was last used, to the minute.

Making and revoking tokens needs the `tokens:manage` permission, which a person who signed in
has unless the installation's access policy says otherwise.

The tokens of `LR_API_TOKENS` remain: they are part of the deployment, can do everything,
never expire, and are changed by changing the setting and restarting. Keep one for getting in
when nothing else works, and give everything else a managed token.

## Behind a proxy

Set `LR_PUBLIC_URL` to the address people use. The server takes its own origin from it — for
the callback address it gives GitHub, and for deciding which requests come from its own pages.
Without it the server goes by the address each request arrived at, which behind a proxy is not
the address in the browser.

## When signing in does not work

The sign-in page says which of these happened:

| The page says | What happened |
|---|---|
| The sign-in took too long or was started elsewhere | The answer from GitHub did not match a sign-in this browser began within the last ten minutes: the tab was left open, cookies are blocked, or the link was opened in another browser. Start again. |
| The sign-in was cancelled | The person chose *Cancel* on GitHub's page. |
| GitHub did not complete the sign-in | GitHub refused the exchange or could not be reached. The server's log has the reason; `incorrect_client_credentials` means the client id or secret is wrong. |
| This account may not sign in here | The account is neither a member of a connected organization nor named in `access.signIn.users` of the control repo — or the run that would have read the change has not happened yet. |

If GitHub itself shows *"The redirect_uri is not associated with this application"*, the
App's callback URL and `LR_PUBLIC_URL` do not agree.

## What has been verified

- The whole flow — PKCE, `state`, the exchange, revocation, who may sign in, session lifetimes,
  sign-out, and the refusal of requests from other sites — runs in the test suite against a
  stand-in that plays GitHub's side as GitHub documents it.
- Against github.com, with a real App: that GitHub recognises the client id and secret, how it
  reports a refused exchange, and the revocation endpoint and its authentication; and that a
  server configured with that App offers GitHub on its sign-in page and sends the browser to
  GitHub with the registered callback address. The project's owner then signed in through
  GitHub in a browser, on a server running on their own machine (2026-12-16), and reached the
  web UI over a real run.
- Sign-in against GitHub Enterprise Server has not been tried. The server signs people in at
  github.com; `LR_GITHUB_API_URL` moves that, together with everything else, to another address.
- Sign-in through an OpenID Connect provider is not built.
