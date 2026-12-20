/**
 * The `sandbox` role: the process recipe code runs in. It reads one job from standard input,
 * evaluates it, and asks the worker — over the same pipe — for every file, setting and request
 * a recipe wants. It is started with an empty environment, holds no credentials, and needs
 * nothing from the filesystem — which, on Linux, it gives up before it is handed a recipe.
 *
 * Keep this module's imports small: it is loaded once per job.
 */
import { defineRecipe, type Recipe, runSandboxChild, type SandboxRecipeSpec } from "@lanterna-rubra/core";
import { compileRecipe } from "@lanterna-rubra/declarative";

import { closeToOthers, giveUpFiles, giveUpNetwork } from "./confine.ts";

export async function resolveRecipe(spec: SandboxRecipeSpec): Promise<Recipe> {
  // A recipe of the standard catalog, which the product shipped before 0.5, was stored without
  // a source: a catalog version of that time may still name one.
  if (spec.source === undefined) {
    throw new Error(
      "its source is not in the catalog version. If it was a recipe of the standard catalog, this version ships none: see the upgrade guide",
    );
  }
  if (spec.kind === "yaml") return compileRecipe(spec.source, `${spec.id}.yml`);
  // A bundle is self-contained, so it can be loaded from memory: nothing is written anywhere.
  const url = URL.createObjectURL(new Blob([spec.source], { type: "text/javascript" }));
  try {
    const module = (await import(url)) as { default?: unknown };
    if (module.default === undefined) throw new Error("the bundle has no default export");
    return defineRecipe(module.default as never);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function runSandboxRole(): Promise<never> {
  // The worker starts this process with no environment, but a launcher may add to it (bubblewrap
  // sets PWD). Recipe code gets none of it, whoever started the process and however.
  for (const name of Object.keys(process.env)) delete process.env[name];
  // Before any recipe code is here: no other process of this user — a recipe process of another
  // job, say — reads this one's memory, and this one opens no file, starts no program and
  // creates no socket, whatever the worker's user may. Where the kernel cannot, the worker is
  // told and says so. The file system goes first, while no thread of the runtime opens files.
  const hardening = { closed: closeToOthers(), files: giveUpFiles(), network: giveUpNetwork() };
  const writer = Bun.stdout.writer();
  // Standard output is the channel to the worker. What recipes print goes to standard error
  // instead, where the worker keeps the last few lines for diagnostics and drops the rest.
  const aside = (chunk: unknown) => {
    try {
      process.stderr.write(typeof chunk === "string" || chunk instanceof Uint8Array ? chunk : String(chunk));
    } catch {
      // Nobody is listening; that is fine.
    }
    return true;
  };
  process.stdout.write = aside as typeof process.stdout.write;
  console.log = console.info = console.debug = console.error;
  await runSandboxChild({
    // In Bun `console` yields the lines of stdin.
    input: console,
    write(line) {
      // The leading line break keeps a message intact even after output that bypassed the
      // redirection above and did not end its line.
      writer.write(`\n${line}\n`);
      void writer.flush();
    },
    resolveRecipe,
    hardening,
  });
  await writer.flush();
  await writer.end();
  process.exit(0);
}

if (import.meta.main) await runSandboxRole();
