import { defineRecipe, fail, pass } from "@lanterna-rubra/sdk";
import { parseCodeowners } from "@lanterna-rubra/sdk/parsers";

export default defineRecipe({
  id: "codeowners-syntax-valid",
  version: "1.0.0",
  title: "CODEOWNERS file is well-formed",
  description:
    "Every line of CODEOWNERS is a path pattern followed by owners written as @user, @org/team or an " +
    "e-mail address, and the file assigns at least one owner. A malformed line is silently ignored by " +
    "the platform, which leaves code without the owner its authors intended.",
  severity: "medium",
  category: "ownership",
  dependsOn: ["codeowners-exists"],

  async check(ctx) {
    const { path } = ctx.dep<{ path: string }>("codeowners-exists").data;
    const { entries, problems } = parseCodeowners(await ctx.files.read(path));

    if (problems.length > 0) {
      return fail({
        message: `${path} has ${problems.length} malformed line${problems.length === 1 ? "" : "s"}; the first is line ${problems[0]?.line}: ${problems[0]?.problem}`,
        evidence: problems.map((problem) => ({ path, line: problem.line, detail: problem.problem })),
      });
    }
    if (!entries.some((entry) => entry.owners.length > 0)) {
      return fail({
        message: `${path} does not assign an owner to anything. Add at least one line such as "* @your-org/your-team".`,
        evidence: [{ path, detail: "no line assigns an owner" }],
      });
    }
    return pass();
  },
});
