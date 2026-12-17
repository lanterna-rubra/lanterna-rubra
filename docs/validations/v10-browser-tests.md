# V10 — Browser tests from `bun test`

**Status: passed — on macOS with WebKit, and in CI on Linux with Chrome.**

## Question

Each view of the web UI is to be tested in a real browser (UI11), in the same `bun test` that
runs everything else — without a second test runner, and without downloading a browser.

## What was tried

`Bun.WebView`, which Bun 1.4 carries: a headless browser view driven from the test process.
On macOS it is the system's WebKit, with nothing to install. Elsewhere it drives an installed
Chrome or Chromium over the DevTools protocol.

`packages/server/test/ui.test.ts` starts a server over an estate with nine days of history
(`ui-estate.ts`), opens one view, signs in through the page, and goes through every view:
what it shows, the states it can be in, a narrow screen, the keyboard, and — computed in the
page — the contrast of every piece of text against what is painted behind it.

## Observed

- The browser tests (22 by now) take under 10 seconds on macOS (Apple silicon), after about 5 seconds of
  building the estate. No dependency was added.
- `click(selector)` waits for the element to be there, still and on top; it does not scroll to
  it, so the tests scroll first. `press("ArrowLeft")` is an editing command, not a key event:
  a test of a key handler dispatches the event itself. `view.url` does not follow
  `history.pushState`; the tests read `location` in the page.
- The tests found two defects that nothing else had: a page that fell back to "Loading…" on
  every change of a filter, and — only when the whole suite ran in one process — a cache in the
  API that was keyed by a catalog version's number without the database it belonged to.

## Decision

`Bun.WebView`. If no browser can be started the suite fails and says what it needs;
`LR_BROWSER_TESTS=off` leaves the browser tests out, loudly.

## Not covered

- **Linux, outside CI.** On CI's hosted Linux runners the `Check` job runs the whole suite,
  the browser tests included, against the Chrome that is installed there: 623 tests, none
  failing, the browser tests within the 40 seconds that file takes. That is the only Linux
  the Chrome backend has run on. The job that runs the server suite inside the Linux sandbox
  leaves the browser tests out (`LR_BROWSER_TESTS=off`), and says so.
- One engine per platform: WebKit on macOS, Chrome on Linux. Firefox is not exercised.
- The dark appearance is rendered and checked for contrast on six pages, not on every state.
- No screen reader is driven. The tests hold what a screen reader depends on — one heading,
  landmarks, names for controls and pictures, focus moving with the page.
