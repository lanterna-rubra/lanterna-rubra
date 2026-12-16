// Regenerate the published JSON Schemas from the Zod schemas. Run: bun run scripts/generate-schema.ts
import { join } from "node:path";

import { configurationJsonSchema, exemptionJsonSchema, policyJsonSchema, recipeJsonSchema } from "../src/index.ts";

const target = join(import.meta.dir, "..", "schema", "recipe.schema.json");
await Bun.write(target, `${JSON.stringify(recipeJsonSchema(), null, 2)}\n`);
console.log(`wrote ${target}`);

const configTarget = join(import.meta.dir, "..", "schema", "config.schema.json");
await Bun.write(configTarget, `${JSON.stringify(configurationJsonSchema(), null, 2)}\n`);
console.log(`wrote ${configTarget}`);

for (const [name, schema] of [
  ["policy", policyJsonSchema()],
  ["exemption", exemptionJsonSchema()],
] as const) {
  const file = join(import.meta.dir, "..", "schema", `${name}.schema.json`);
  await Bun.write(file, `${JSON.stringify(schema, null, 2)}\n`);
  console.log(`wrote ${file}`);
}
