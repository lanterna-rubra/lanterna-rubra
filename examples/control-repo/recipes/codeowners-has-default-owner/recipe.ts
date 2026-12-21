import { defineRecipe, fail, pass } from "@lanterna-rubra/sdk";
import { parseCodeowners } from "@lanterna-rubra/sdk/parsers";

export default defineRecipe({
  id: "codeowners-has-default-owner",
  version: "1.0.0",
  title: "CODEOWNERS has a default owner",
  description:
    "A `*` rule gives every file an owner. Without it, files that match no other rule have no reviewer, " +
    "and new directories are unowned until somebody remembers to add them.",
  severity: "medium",
  category: "ownership",

  // `ownership.ownership-codeowners-exists` is the recipe `ownership-codeowners-exists` of the
  // package @lanterna-rubra/recipes-ownership, which lanterna-rubra.yml names: a package's recipe
  // goes by its package's namespace. It runs first, and this recipe runs only if it passed; when
  // the repository has no CODEOWNERS at all, this one is reported as blocked.
  dependsOn: ["ownership.ownership-codeowners-exists"],

  async check(ctx) {
    // The dependency hands over where it found the file.
    const { path } = ctx.dep<{ path: string }>("ownership.ownership-codeowners-exists").data;
    const { entries } = parseCodeowners(await ctx.files.read(path));

    // Later rules win in CODEOWNERS, so the last `*` rule is the one in effect.
    const fallback = entries.filter((entry) => entry.pattern === "*").at(-1);
    if (fallback && fallback.owners.length > 0) return pass();

    return fail({
      message: fallback
        ? `${path} has a "*" rule, but it names no owner.`
        : `${path} has no "*" rule, so files that match no other rule have no owner. Add "* @your-org/your-team" as the first line.`,
      evidence: [{ path, line: fallback?.line, detail: fallback ? "the * rule has no owners" : "no * rule" }],
    });
  },
});
