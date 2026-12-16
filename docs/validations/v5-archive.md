# V5 — Archive extraction on Bun

**Status: passed** on macOS arm64 with Bun 1.4.5. To be repeated on Linux in CI; nothing in the
code is specific to a platform.

## Question

A worker obtains a repository as the provider's `tar.gz` archive of one commit and has to
unpack it in-process — no `git`, no `tar` binary in the image — without the memory it uses
growing with the archive, and without an archive being able to write outside its workspace
(task GH6).

## What was built

`extractTarGz` in `packages/provider-github/src/tar.ts`: a tar reader of about 250 lines over
the platform's `DecompressionStream`. It reads headers and file bodies from the stream as they
arrive and writes each file as its bytes come. It understands the `ustar` format, GNU long
names and pax extended headers — which is what GitHub's archives use for long paths and for the
commit id in a global header.

Bun's own archive API was not used: an untrusted archive needs every entry inspected before
anything is written, and limits enforced part-way through, which is simplest to guarantee in
code that is ours.

## Measured

[`v5-archive/measure.ts`](v5-archive/measure.ts) builds an archive with the system's `tar` out
of 20,000 files of 100 KB — half source-like text, half random bytes — and unpacks it.

| | |
|---|---|
| Archive | 2.0 GB unpacked, 1.02 GB compressed, 20,000 files in 3,400 directories |
| Time to unpack | 2.5 s (about 820 MB of content a second) |
| Memory of the process before | 23 MB |
| Peak memory while unpacking | 71 MB |
| The same archive with a limit of 256 MB | Refused after 0.3 s: `The repository is larger than the limit of 268435456 bytes` |

Memory does not follow the size of the archive: 2 GB pass through a process that never holds
more than about 50 MB of them.

## What the tests assert

In `packages/provider-github/test/provider.test.ts` ("content"), against archives built by
hand and by the fake provider:

- What the engine reads from a downloaded repository is what the commit contains. A Git LFS
  file arrives as its pointer; a submodule as an empty directory.
- An archive cannot write outside the workspace — not through an absolute path, `..`, or a
  link — and leaves no special files behind. Links are created only after every file is in
  place, and only when they point inside the repository; the others are left out and reported.
- A size limit and an entry-count limit stop a download part-way.
- A truncated archive is an error, not a short repository.
- Memory stays flat while a large archive is extracted.

## Decision

The in-process reader is what M1 ships. No fallback is needed.
