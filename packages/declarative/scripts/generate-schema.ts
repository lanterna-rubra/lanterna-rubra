// Regenerate schema/recipe.schema.json from the Zod schema. Run: bun run scripts/generate-schema.ts
import { join } from "node:path";

import { configurationJsonSchema, recipeJsonSchema } from "../src/index.ts";

const target = join(import.meta.dir, "..", "schema", "recipe.schema.json");
await Bun.write(target, `${JSON.stringify(recipeJsonSchema(), null, 2)}\n`);
console.log(`wrote ${target}`);

const configTarget = join(import.meta.dir, "..", "schema", "config.schema.json");
await Bun.write(configTarget, `${JSON.stringify(configurationJsonSchema(), null, 2)}\n`);
console.log(`wrote ${configTarget}`);
