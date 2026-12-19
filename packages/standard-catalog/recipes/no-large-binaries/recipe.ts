import { defineRecipe, fail, pass, z } from "@lanterna-rubra/sdk";

const MB = 1024 * 1024;

export default defineRecipe({
  id: "no-large-binaries",
  version: "1.0.0",
  title: "Repository contains no large files",
  description:
    "Large files make every clone and every CI run slower, forever: Git keeps each version. " +
    "Build output belongs in an artifact store and large assets in Git LFS.",
  severity: "low",
  category: "contents",
  params: z.object({
    maxSizeMb: z.number().positive().default(5).describe("Largest file size allowed, in megabytes."),
  }),

  async check(ctx) {
    const limit = ctx.params.maxSizeMb * MB;
    const large = (await ctx.files.list()).filter((file) => file.size > limit).sort((a, b) => b.size - a.size);
    if (large.length === 0) return pass();

    const size = (bytes: number) => `${(bytes / MB).toFixed(1)} MB`;
    return fail({
      message: `${large.length} file${large.length === 1 ? " is" : "s are"} larger than ${ctx.params.maxSizeMb} MB; the largest is ${large[0]?.path} (${size(large[0]?.size ?? 0)})`,
      evidence: large.map((file) => ({ path: file.path, detail: size(file.size) })),
    });
  },
});
