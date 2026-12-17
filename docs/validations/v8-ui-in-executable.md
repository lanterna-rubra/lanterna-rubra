# V8 — A web UI inside the compiled executable

**Status: passed** on macOS, and built for both Linux targets; the Linux executables are
exercised by CI, not on the machine this was written on.

## Question

The server is one executable (§6 of the first specification). Can a SolidJS application be bundled with Bun alone,
carried inside `bun build --compile`, and served from memory with the right caching — and
what does it add?

## What was tried

- **Bundling.** `Bun.build` with an HTML entry point, `target: "browser"`, minified, with one
  plugin: Solid's JSX is not React's, and Bun does not compile it. `@solidjs/compiler` (Solid
  2's own compiler, a native module with a WebAssembly fallback) turns each `.tsx` file into
  plain TypeScript in an `onLoad` hook; Bun does everything else — TypeScript, CSS, hashing
  the names, writing the page that refers to them. `packages/ui/build.ts` is 60 lines.
- **Embedding.** A Bun macro (`packages/server/src/api/ui-macro.ts`) reads the built files
  while the server is bundled and leaves them in the program as text. No file travels beside
  the executable, and nothing is unpacked at start-up.
- **Serving.** From memory: the page with `no-cache` and a strict content security policy,
  the assets `immutable` under names that carry their hash, gzip prepared once at start-up.

## Observed

| | |
|---|---|
| Build time of the UI | about 20 ms |
| The whole UI — nine views, charts, router, API client | 140 KB of script, 12 KB of stylesheet, 0.8 KB of page |
| As a browser downloads it (gzip) | 47 KB, 3.4 KB, 0.5 KB |
| Added to the server executable | about 150 KB, on 87 MB (macOS arm64) and 106 MB (Linux) — under 0.2% |
| Run-time dependencies added to the server | none |
| Build-time dependencies added | `solid-js`, `@solidjs/web`, `@solidjs/compiler` |

- The compiled executable serves the UI with `packages/ui/dist` moved away: the role test
  passes against it (`LR_SERVER_BIN=dist/lanterna-rubra-darwin-arm64`).
- The macro also runs when the server is started from source. Without a build it yields
  nothing: the server serves the API alone and logs that the build carries no UI. Both cases
  are in the role test.
- `bun run build:server --all` produces both Linux executables on macOS with the UI inside
  (the page's text is found in each). They cannot be run here; the CI job that runs the role
  test against each of them now also asks for the page and its script.
- The page renders and works under `default-src 'none'; script-src 'self'; style-src 'self'`:
  Solid needs neither inline script nor inline style, as long as the application sets no
  `style` attribute. Charts are SVG with classes.

## Decision

As tried. Bun plus one compiler plugin; a macro for embedding; no front-end server, no
bundler of another kind, no step outside `bun run build:server`.

Loading the framework from a public CDN instead was considered, and is not done: it would save
about 20 KB of a 100 MB executable, and in exchange the UI would stop working on a network
without internet access, every page view would be reported to a third party, the content
security policy would have to admit another host's scripts into a page that holds a session,
and the compiled application and the runtime it was compiled for could drift apart.

## Not covered

- The size is held by a test as a budget (70 KB of script, compressed), not minimised.
- Serving under a path prefix is not supported: assets are named from the root.
