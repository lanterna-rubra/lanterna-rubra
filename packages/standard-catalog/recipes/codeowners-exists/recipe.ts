import { defineRecipe, fail, pass } from "@lanterna-rubra/sdk";

/** Where a CODEOWNERS file is honored, in order of precedence. */
export const CODEOWNERS_LOCATIONS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];

export interface CodeownersLocation {
  /** Path of the CODEOWNERS file that is in effect. */
  path: string;
}

export default defineRecipe({
  id: "codeowners-exists",
  version: "1.0.0",
  title: "Repository has a CODEOWNERS file",
  description:
    "A CODEOWNERS file names who is responsible for the code and who reviews changes to it. " +
    "It is looked for in .github/, the repository root and docs/, in that order.",
  severity: "high",
  category: "ownership",

  async check(ctx) {
    for (const path of CODEOWNERS_LOCATIONS) {
      if ((await ctx.files.glob(path)).length > 0) {
        // Dependents read the file from wherever it was found.
        return pass<CodeownersLocation>({ data: { path } });
      }
    }
    return fail({
      message: `No CODEOWNERS file found (looked in ${CODEOWNERS_LOCATIONS.join(", ")}). Add one that names the owning team.`,
      evidence: [{ path: CODEOWNERS_LOCATIONS[0], detail: "not found" }],
    });
  },
});
