# Technical validations

Questions that had to be answered by trying, not by reasoning. Each file records what was
tried, what was observed, and the decision. V1–V4 come from §11.3 of the [first specification](../old/SPEC.old.md), V5–V7 from the
[M1 task list](../old/m1-tasks.md), V8–V11 from the [M2 task list](../old/m2-tasks.md), V12–V15 from the
[M3 task list](../old/m3-tasks.md). Status as of 2026-12-17:

| # | Question | Status | Outcome |
|---|---|---|---|
| [V1](v1-os-sandbox.md) | OS-level sandbox from an unprivileged container | **Open for containers** | The `sandbox` level is built on bubblewrap (Linux) and `sandbox-exec` (macOS). Both pass the hostile-recipe suite — the Linux one in CI, on a hosted runner, which is a virtual machine. From inside an unprivileged container it has not been tried, so the Compose files default to the `process` level. |
| [V2](v2-catalog-build.md) | Catalog build inside the compiled executable | **Passed** | Works as designed. No fallback needed. |
| [V3](v3-runtime-bundles.md) | Loading recipe bundles at run time | **Passed** | Works, including bundles that carry their own copy of the SDK. |
| [V4](v4-node-libraries.md) | pg-boss, the PostgreSQL driver and Octokit on Bun | **Superseded in part** | The PostgreSQL driver (`pg`, under Kysely) is confirmed by the whole server test suite, which runs on a real PostgreSQL 18. pg-boss and Octokit were not adopted: M1 has its own queue and its own GitHub client, for the reasons in the M1 task list. |
| [V5](v5-archive.md) | Archive extraction on Bun, streaming and safe | **Passed** | 2 GB unpacked in 2.5 s with 71 MB of memory; hostile archives refused. |
| [V6](v6-inventory-cost.md) | Cost of inventory and of a full run on the GitHub API | **Measured in part** | A complete run with a real GitHub App on 209 repositories. The inventory query takes about 90 ms per repository and GitHub stops it at 10 seconds, so pages are 50, not 100; at 2 points a page. A full run of 10,000 repositories fits one installation's budget by arithmetic from the published limits; not yet confirmed with a real App at that size. |
| [V7](v7-planner-scale.md) | The planner at two million pairs | **Passed** | Under 3 seconds on an untuned PostgreSQL. |
| [V8](v8-ui-in-executable.md) | A web UI inside the compiled executable | **Passed** | SolidJS bundled by Bun with one compiler plugin, embedded by a macro, served from memory. About 150 KB on a 100 MB executable; 47 KB for a browser to download. The Linux executables are built here and exercised in CI. |
| [V10](v10-browser-tests.md) | Browser tests from `bun test` | **Passed** | `Bun.WebView`: the system's WebKit on macOS, an installed Chrome elsewhere — which is what CI runs them on, on Linux. No dependency. |
| [V11](m2-scale.md#v11-how-the-derivation-is-done) | Deriving statuses, findings, scores and snapshots for two million pairs | **Passed, by another way** | Not set-based in PostgreSQL: derived in the server's process for the repositories whose inputs changed, and written in batches. 8 seconds for 1.9 million pairs; 0.4 on a quiet night. |
| [V12](v12-writing-to-github.md) | A commit by the App that GitHub shows as verified | **Passed** | A tree, a commit without an author and a ref, through the Git Data API: three requests, one commit of any number of files, shown as Verified and made by the App's bot. |
| [V13](v12-writing-to-github.md) | GitHub's limits for requests that create content | **Read, and stayed under** | Deliveries are paced per connection under the documented secondary limits: 60 a minute and 400 an hour, against 80 and 500. [Measured against the fake provider](m3-scale.md): a run that opens 50 pull requests makes 200 such requests, 56 in its busiest minute. GitHub's own answer at that pace has not been tried. |
| [V14](v12-writing-to-github.md) | What a token narrowed to one repository can and cannot do | **Passed** | A read token is refused every write; a write token is refused in another repository; labels that exist can be put on with `pull_requests: write`. |
| [V15](v12-writing-to-github.md) | Reading the state of many pull requests at once | **Passed** | One GraphQL request for 100 pull requests costs one point. Who closed one, and whether it can be merged, come with it. |
| V16 | A second catalog version, built from a ref and not activated | **Passed, in the tests** | Stored as a catalog version marked as a preview's: never the active or the newest one, in no list, and its recipes not added to the catalog's history. Evaluating with it leaves results, findings, scores, snapshots and the cache of fingerprints as they were — held by the test of M3's W10, not by a record of its own. |

[The M1 scale measurement](m1-scale.md) is the record that exit conditions Y4, Y5 and Y11 and
task ST5 refer to; [the M2 scale measurement](m2-scale.md) the one for Z11, RSV4, SNP5 and
UPG2; [the M3 scale measurement](m3-scale.md) the one for W13;
[what metrics and traces cost](metrics-and-traces-cost.md) the one for O1 and TS7 of the
[metrics and traces task list](../old/metrics-and-traces-tasks.md);
[workers that follow the work](worker-autoscaling.md) the one for S7, S8 and S9 of the
[worker autoscaling task list](../old/worker-autoscaling-tasks.md);
[reading and writing a real project at Azure DevOps](azure-devops.md) the one for AX6, AX7
and AX8 of the [Azure DevOps task list](../old/azure-devops-tasks.md);
[an installation that is changed while it runs](settings-in-the-control-repo.md) the one for
TE6 and SE14 of the
[task list of settings in the control repo](../old/settings-in-the-control-repo-tasks.md).

Still open: V1 from inside a container, and the parts of V6 that need a GitHub App on a large
organization. V9 (OIDC on Bun) is deferred with OIDC itself.
