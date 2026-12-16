# Technical validations (SPEC §11.3)

Spikes that had to be answered before M1. Each file records what was tried, what was observed,
and the decision. Status as of 2026-12-16:

| # | Question | Status | Outcome |
|---|---|---|---|
| [V1](v1-os-sandbox.md) | OS-level sandbox from an unprivileged container | **Not run** | Needs a Linux container runtime; none was available on the machine M0 was built on. Procedure and decision criteria are written down. |
| [V2](v2-catalog-build.md) | Catalog build inside the compiled executable | **Passed** | Works as designed. No fallback needed. |
| [V3](v3-runtime-bundles.md) | Loading recipe bundles at run time | **Passed** | Works, including bundles that carry their own copy of the SDK. |
| [V4](v4-node-libraries.md) | pg-boss, the PostgreSQL driver and Octokit on Bun | **Partly run** | Octokit: confirmed, with one finding about GraphQL throttling. pg-boss and the PostgreSQL driver: not run, need a PostgreSQL server. |

V1 and the database half of V4 remain open and still gate M1.
