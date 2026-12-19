#!/usr/bin/env bun
// The `sandbox` role is started once per job, so it must not pay for loading the rest of the server.
if (process.argv[2] === "sandbox") {
  const { runSandboxRole } = await import("./evaluation/sandbox-role.ts");
  await runSandboxRole();
} else {
  const { main } = await import("./main.ts");
  process.exit(await main(process.argv.slice(2)));
}

export {};
