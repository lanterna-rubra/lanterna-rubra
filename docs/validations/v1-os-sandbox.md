# V1 — OS-level sandbox from an unprivileged container

**Status: not run.** It needs a Linux container runtime. None was running on the machine M0 was
built on (the Docker CLI is installed; no daemon, and Colima has no instance), and creating a
virtual machine was not something to do unasked. This validation still gates M1.

## Question

Bun has no permission model, so recipe code is confined by the operating system (SPEC §8.5).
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
- The measured overhead, which feeds the worker sizing in SPEC §8.8.

## What M0 does in the meantime

Recipes run in-process behind a serializing transport boundary (decision P1 in
[m0-tasks.md](../m0-tasks.md)). That is appropriate for `lr` on an author's machine running
their own organization's recipes, and it is not a security boundary.
