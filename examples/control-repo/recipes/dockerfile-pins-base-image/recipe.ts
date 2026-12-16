import { defineRecipe, fail, pass } from "@lanterna-rubra/sdk";

/** The image a `FROM` line builds on, or undefined when the line is not a `FROM`. */
export function baseImage(line: string): string | undefined {
  const match = /^\s*FROM\s+(?:--\S+\s+)*(\S+)/i.exec(line);
  return match?.[1];
}

/** Pinned means a digest, or a tag other than `latest`. */
export function isPinned(image: string): boolean {
  if (image.includes("@sha256:")) return true;
  const tag = /:([^/:]+)$/.exec(image)?.[1];
  return tag !== undefined && tag !== "latest";
}

export default defineRecipe({
  id: "dockerfile-pins-base-image",
  version: "1.0.0",
  title: "Dockerfiles pin their base image",
  description:
    "A base image without a tag, or tagged `latest`, changes underneath the build without a commit: " +
    "the same source can produce a different image tomorrow, and a broken upstream release breaks every build at once.",
  severity: "medium",
  category: "supply-chain",

  // Repositories without a Dockerfile are not applicable, rather than passing.
  appliesTo: { fileExists: ["Dockerfile", "**/Dockerfile"] },

  async check(ctx) {
    const evidence: Array<{ path: string; line: number; detail: string }> = [];

    for (const path of await ctx.files.glob(["Dockerfile", "**/Dockerfile"])) {
      const stages = new Set<string>();
      const lines = (await ctx.files.read(path)).split("\n");
      lines.forEach((line, index) => {
        const image = baseImage(line);
        if (image === undefined) return;
        const stage = /\sAS\s+(\S+)\s*$/i.exec(line)?.[1];
        if (stage) stages.add(stage.toLowerCase());
        // `scratch`, an earlier build stage and a build argument are not images to pin here.
        if (image === "scratch" || stages.has(image.toLowerCase()) || image.includes("$")) return;
        if (!isPinned(image)) evidence.push({ path, line: index + 1, detail: `${image} is not pinned to a version` });
      });
    }

    if (evidence.length === 0) return pass();
    return fail({
      message: `${evidence.length} base image${evidence.length === 1 ? " is" : "s are"} not pinned to a version. Use a specific tag (node:22.11-slim) or a digest.`,
      evidence,
    });
  },
});
