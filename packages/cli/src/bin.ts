#!/usr/bin/env bun
// Said here, before anything is loaded: on an older Bun the first thing to fail would be an
// import, with a message about something the person never asked for.
const NEEDS = "1.5.0";
if (Bun.semver.order(Bun.version, NEEDS) < 0) {
  console.error(`lr needs Bun ${NEEDS} or later, and this is Bun ${Bun.version}. Run: bun upgrade`);
  process.exit(1);
}

// The rest is loaded only now, which is why it is not imported at the top.
const [{ processIo }, { main }] = await Promise.all([import("./io.ts"), import("./main.ts")]);
process.exitCode = await main(process.argv.slice(2), processIo());

export {};
