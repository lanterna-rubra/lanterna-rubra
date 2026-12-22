# The web UI

The server's `api` role serves a web UI at its own address: open `http://<server>:8080/` in a
browser. It is the same data the [API](api.md) gives, laid out for the questions people ask —
how are we doing, what is wrong with this repository, where does this recipe fail, what did
last night's run do.

There is nothing to install and nothing to configure. The UI is inside the server's executable
and its container image; it needs no other server, and no other host: every page loads from
the server alone, so it works on a network with no way out.

## Getting in

The first page is the sign-in page ([Signing in](sign-in.md)):

- **Sign in with GitHub**, where the installation has set it up.
- **Sign in with an API token** — one of `LR_API_TOKENS`, or one made on the API tokens page.
  This always works.

A page asked for before signing in is the page shown after it. A link to a view — with its
filters — can be sent to someone else.

What a person may do follows from their permissions, as everywhere in the API. Someone who may
only read sees no **Rescan**, **Evaluate everywhere** or **Start a run** button; the server
refuses those requests in any case.

## Finding an answer

**How are we doing?** The **Overview**. The large figure is the score of everything in scope
today; the line beside it is that score over time, with a mark on each day the control repo
changed — a drop on the day a recipe became enforced is the recipe, not the repositories.
Below: how many repositories have each grade, what is open by severity, and which recipes fail
in most places. For one team or tier, choose its row under **Groups**: the same page, for that
group alone.

**What got better or worse?** **Biggest movers** on the overview: the repositories whose score
rose and fell most. Each leads to the repository, whose own trend shows the day it moved.

**What is wrong with my repository?** **Repositories**, then the repository — by name in the
search field, or from any list that names it. The page starts with the score, and **Recipes applied
here** lists what each recipe found, failures first, each with its message and whether it is
enforced or only advised — an advised one costs no points. **Evidence** on a row shows what
the recipe saw — the file, the line, the setting — and **Since** when it has failed.
**Policies** says why each recipe applies here, and **Rescan** evaluates the repository again once it is fixed,
without waiting for the night.

**Who still fails this recipe?** **Recipes**, then the recipe. Its compliance over time, and
under **Repositories where it fails** every repository it fails on. The same list with more
to choose by is **Findings**: by severity, by enforcement, by age, **Regressions only** — and
**Download as CSV** gives the list as filtered to a spreadsheet.

**What is overdue?** **Findings**, oldest first, with **Open for at least** set to *30 days*
or *90 days*.

**What have we excused, and is it still needed?** **Exemptions**: each with its reason, its
end and what it covers. **Ending soon** shows those about to run out; and a row says so when
results it covers already pass — there the exemption is no longer needed, and can be deleted
from the control repo.

**What did we open, and what became of it?** **Fixes** — every pull request of ours, and with
*Pull requests open longest* those nobody has decided. **Remediation** says what the next
night would open by itself, and has the switch that stops everything
([Fixes](fixes.md)).

**Did last night's run work?** The line above every page says so when it did not. **Runs**
has each run with its stages and counts, and the error of one that failed
([reading a run](operations.md#reading-a-run)).

**How does a script get in?** **API tokens**
([Tokens for automation](sign-in.md#tokens-for-automation)).

## The pages

| Page | What it answers |
|---|---|
| **Overview** `/` | The score of the whole estate today and over time, with the days on which the control repo changed marked; how many repositories have each grade; open findings by severity; the pull requests of ours over the period — opened, merged, declined, open, and findings they fixed; the recipes that fail in most places; the repositories whose score moved most; and the same figures for every group — connection, organization, visibility, and each attribute named in `rollups.dimensions`. |
| **A group** `/groups/<dimension>/<value>` | The overview for one group — a team, a tier — and its repositories, lowest score first. |
| **Repositories** `/repositories` | Every repository in scope, lowest score first; by name, grade and visibility. |
| **A repository** `/repositories/<id>` | Its score and why: every recipe a policy applies to it, with status, enforcement and the policy that decided it, the message, the evidence, and since when; the exemptions in effect; the policies that match. **Rescan** evaluates it now. |
| **A fix** `/repositories/<id>/fixes/<recipe>` | Reached from **Fix…** on a failing recipe that comes with a [fix](fixes.md): whether a pull request can be proposed now, and why not when it cannot; **Propose fix** and **Show the change first**; the fix under way, followed as it goes, or the latest one — its state, its pull request, and its change as a diff, file by file. A repository's page lists its fixes. |
| **Recipes** `/recipes` | The catalog, with each recipe's compliance and how many repositories it fails on. |
| **A recipe** `/recipes/<id>` | What it checks, its compliance over time, where it fails, and how it has been running — how often it ended in an error and how long it takes. **Evaluate everywhere** runs it on every repository now. For a recipe with a fix, **Its fix**: what became of its pull requests, whether its auto mode is suspended — with **Resume auto mode** — its campaigns, and the form that begins one: it says what the campaign would cover before **Start the campaign** can be pressed. |
| **Fixes** `/fixes` | Every fix across all repositories, with its state, why it was rejected where it was, its pull request and who asked — a person, a policy or a campaign; by state, recipe and age. **Pull requests open longest** is one click. |
| **Remediation** `/remediation` | Whether anything can be written and why not; **Pause everything**, which asks twice, and **Resume**; the limits, what the next nightly run would open by itself and what each limit holds back; recipes whose auto mode is suspended; the campaigns; and fixes by state. |
| **A campaign** `/campaigns/<id>` | What it covers and how far it is — opened, merged, declined, open, remaining — day by day; **Pause**, **Resume**, and **Cancel the campaign**, which asks twice. |
| **Findings** `/findings` | Every failure of an applied recipe, oldest first; by state, severity, enforcement, age and regressions. The list as filtered can be downloaded as CSV. |
| **Exemptions** `/exemptions` | What is excused, why and until when — and which exemptions cover results that already pass. |
| **Runs** `/runs`, `/runs/<id>` | What the server did: each run's stages, timings and counts, and the error of one that failed. A run in progress is followed as it goes. |
| **API tokens** `/tokens` | The tokens automation uses: who made each, what it may do, when it was last used and when it ends. A token is made here — and shown once — and revoked here. The page exists for those who may manage tokens ([Tokens for automation](sign-in.md#tokens-for-automation)). |

From the overview, the message, evidence and date of a failing recipe in one repository are
two clicks away: the recipe, then the evidence of its row.

Above every page a line appears when there is something to know before reading the figures: a
run is waiting or in progress, the last run failed (what is shown is then the last good data),
a recipe was suspended, remediation is paused or in dry-run mode, or nothing has been
evaluated yet.

On an installation that cannot write, none of the controls that would — proposing a fix,
beginning a campaign, pausing — is offered: where they would be, the page says once that fixes
need write access, and why this installation has none.

### Reading the charts

A trend has one point per day on which a run completed. **A break in the line is a day
without one** — it is never drawn across. Move the pointer over a chart, or focus it and use
the arrow keys, to read a day. Every chart has **Show as a table** under it, with the same
figures.

A score of "Not scored" means no enforced recipe passed or failed — not zero. An asterisk
beside a grade means it is held at C because a critical recipe fails
([Policies, exemptions and scores](policies.md)).

## The score badge

A README can show its repository's grade:

![standards: B · 84](assets/badge-example.svg)

Badges are off until the control repo's `lanterna-rubra.yml` says `access.badges: true` and a
run has read it. Then the page of every repository has a **Badge** section with the picture
and the line of Markdown to paste into the README.

A README is fetched by the provider's image proxy, which cannot sign in — so a badge is
served to anyone who has its address, and the address contains a key that cannot be guessed,
one per repository. Whoever can read the README can therefore read the grade and the score,
and nothing else: the picture names neither the repository nor anything a recipe said. Put the
line in a README only where its readers may know the grade. With `access.badges` off again,
every badge address answers "not found" — from the run that reads it, with nothing restarted.

The picture is cached for five minutes by whoever fetches it; a provider's proxy may keep it
longer.

## What it asks of a browser

Current versions of Chrome, Edge, Firefox and Safari. JavaScript is required. The pages follow
the system's light or dark appearance unless one is chosen with the switch at the foot of the
navigation; the choice is kept in that browser and nowhere else. They work with a keyboard
alone, and fit a phone: the navigation moves from the side to the top, and a table wider than
the screen scrolls inside its own frame.

## How it is served

- `GET /` and every other address that is not the server's own (`/api`, `/auth`, `/internal`,
  `/healthz`, `/readyz`, `/assets`) answer with the page; the UI finds its own way among its
  pages. The page is never cached.
- `GET /assets/*` are the page's script and stylesheet. Their names carry a hash of their
  content, so they are cached for good and replaced by a new release; they are sent
  compressed.
- The page is served with a content security policy that allows scripts, styles and requests
  from the server's own origin and nothing else — no inline script, no other host, no frame
  around it.

The UI has no endpoint of its own. Every request it makes is an operation of the
[OpenAPI document](api.md); a test fails if that stops being true.

Behind a reverse proxy nothing special is needed beyond what [signing in](sign-in.md#behind-a-proxy)
needs. The UI expects to be served at the root of its host, not under a path prefix.

Only the `api` role (and `all`) serves it. A server built from source without building the UI
first serves the API alone and says so in its log.

## Working on it

The sources are in `packages/ui`: [SolidJS](https://www.solidjs.com/), bundled by Bun. One
stylesheet, `src/styles.css`, holds the whole look: every colour is a token with a light and a
dark value, and no component carries a style of its own — the page's security policy would
refuse it. The few pictures are line drawings in `src/components/icons.tsx`; there is no icon
font and no web font.

```bash
bun run ui:demo      # the UI over a made-up estate with nine days of history
bun run build:ui     # packages/ui/dist; build:server does this first
```

`ui:demo` prints an address and two throw-away tokens, one that may do everything and one that
may only read. After a change, build and start it again.

Its tests run with everything else, under `bun test`:

- what needs no browser — addresses, wording, the geometry of the charts, the API client;
- the build: one page, one script, one stylesheet, nothing from another host, and a size
  budget for what a browser downloads;
- each view in a real browser, over the demo estate: what it shows, every state it can be in,
  the keyboard, a narrow screen, and the contrast of every piece of text in both appearances. The browser is the
  system's WebKit on macOS and an installed Chrome elsewhere; `LR_BROWSER_TESTS=off` leaves
  these out and says so.

## What it does not do

- Nothing about the estate can be changed from the UI except asking for a run, asking for a
  fix, running a campaign, and pausing what writes. Policies, exemptions and recipes are
  written in the control repo.
- A cool-down after a declined pull request cannot be overridden from the UI:
  `lr server fix --override` does that.
- A preview has no page: `lr preview` prints it, and the API returns it.
- The audit log, the policies as a list, and a repository's settings and attributes are in the
  API and have no page.
- A recipe's health is computed from the most recent evaluation records the API returns in one
  page, not from all of them.
- A group that is an organization read through more than one connection shows its figures but
  not its list of repositories.
- English only.
