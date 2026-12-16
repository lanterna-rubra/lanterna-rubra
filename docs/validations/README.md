# Technical validations (SPEC §11.3)

Questions that had to be answered by trying, not by reasoning. Each file records what was
tried, what was observed, and the decision. V1–V4 come from SPEC §11.3, V5–V7 from the
[M1 task list](../m1-tasks.md), V8–V11 from the [M2 task list](../m2-tasks.md). Status as of 2026-12-16:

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
| [V10](v10-browser-tests.md) | Browser tests from `bun test` | **Passed on macOS** | `Bun.WebView`: the system's WebKit on macOS, an installed Chrome elsewhere. 22 tests in under 10 seconds, no dependency. Not yet seen running on Linux. |

[The M1 scale measurement](m1-scale.md) is the record that exit conditions Y4, Y5 and Y11 and
task ST5 refer to.

Still open: V1 from inside a container, the parts of V6 that need a GitHub App on a large
organization, V10 on Linux, and V11. V9 (OIDC on Bun) is deferred with OIDC itself.
