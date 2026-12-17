# V1 — OS-level sandbox from an unprivileged container

**Status: answered for a Linux machine, tried and still open for a container (2026-12-17).** M1 built the
`sandbox` level without waiting for this: bubblewrap on Linux, `sandbox-exec` on macOS
(`packages/server/src/isolation.ts`), with a suite of hostile recipes that tries each escape
(`packages/server/test/hostile.test.ts`).

- **macOS: verified.** The suite passes at the `sandbox` level: no network, no reads outside
  the workspace, no writes inside it, no child processes, no environment.
- **Linux, on a virtual machine: verified in CI.** The job `sandbox-linux` runs the whole
  server suite at the `sandbox` level on a GitHub-hosted Ubuntu runner and fails if the sandbox
  cannot start ([CI run 49830615688](https://github.com/lanterna-rubra/lanterna-rubra/actions/runs/49830615688)). Opening a socket, reading outside the workspace, writing, and starting
  a program all fail there, and the well-behaved recipes of the same job complete. Its first
  run found one leak: bubblewrap sets `PWD` after clearing the environment. The sandbox
  process now clears its own environment before any recipe is loaded.
- **Linux, from inside a container: tried, not working yet (2026-12-17).** This is the original
  question. A worker of the server's image, told to use `sandbox`, on Docker in an
  Ubuntu 24.04 virtual machine (kernel 6.8, which restricts unprivileged user namespaces
  through AppArmor):
  - with Docker's default security settings it refuses to start:
    `bwrap: No permissions to create new namespace`;
  - with `seccomp=unconfined`: `bwrap: Failed to make / slave: Permission denied`;
  - with `seccomp=unconfined` and `apparmor=unconfined`:
    `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`.

  In each case the server said why and exited, and ran nothing with less. Not tried: a host
  that allows unprivileged user namespaces, and a seccomp profile narrower than none.
- **Known limit:** bubblewrap does not stop a sandboxed process from starting a copy of itself
  — only the programs it can see are limited; the job's timeout and memory cap still apply.
- **Consequence:** `process` is the default level, of the server and of the Compose files, and
  the server refuses to start at `sandbox` where the mechanism does not work (R11) rather than
  run with less.

The procedure below still stands for the part that is open: which mechanism works from inside
an unprivileged container.

## Question

Bun has no permission model, so recipe code is confined by the operating system (§8.5 of the first specification).
The `sandbox` isolation level assumes a worker can start a child process that has no network, a
read-only view of one directory and cannot create processes — from inside a container running
with default Docker and default Kubernetes security settings, where the worker itself is
unprivileged.

## Procedure

Run each mechanism from inside `docker run --rm debian:stable-slim` (default seccomp profile,
default capabilities, non-root user), and again with the Kubernetes `RuntimeDefault` seccomp
profile and `allowPrivilegeEscalation: false`:

| Mechanism | What to check |
|---|---|
| Unprivileged user namespaces (`unshare --user --net --mount --pid`) | Whether `CLONE_NEWUSER` is permitted by the default seccomp profile and the host's `kernel.unprivileged_userns_clone` / AppArmor settings |
| Bubblewrap (`bwrap --unshare-all --ro-bind`) | Same dependency on user namespaces; whether it works without setuid |
| Landlock (filesystem and, on kernel 6.7 or later, TCP rules) | Whether the container's kernel offers it; needs no privileges by design |
| seccomp filter installed by the child itself | Deny `socket`, `connect`, `clone`, `fork`, `execve` after start-up; needs no privileges |

For each mechanism that works, the child is the Bun sandbox process evaluating one recipe, and
the test asserts that: an outbound connection fails; a read outside the mounted directory fails;
a write inside it fails; `Bun.spawn` fails; and the recipe's result still comes back.

Measure start-up overhead per job (median and p95 over 200 runs) against a plain child process.

## Decision this must produce

- Which mechanism, under which conditions, becomes the `sandbox` level.
- Whether `sandbox` or `container` is the production default. If no mechanism works under
  default Kubernetes settings, `container` (one short-lived pod or container per job) is the
  default and `sandbox` is documented as requiring a relaxed seccomp profile.
- The measured overhead, which feeds the worker sizing in §8.8. of the first specification
