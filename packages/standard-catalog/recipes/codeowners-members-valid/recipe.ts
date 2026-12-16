import { defineRecipe, fail, pass } from "@lanterna-rubra/sdk";
import { parseCodeowners } from "@lanterna-rubra/sdk/parsers";

/** Remove the given owners from one CODEOWNERS line, leaving pattern, spacing and comments alone. */
export function removeOwnersFromLine(line: string, owners: readonly string[]): string {
  let out = line;
  for (const owner of owners) {
    const escaped = owner.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`[ \\t]+${escaped}(?=[ \\t#]|$)`, "g"), "");
  }
  return out;
}

export default defineRecipe({
  id: "codeowners-members-valid",
  version: "1.0.0",
  title: "Everyone in CODEOWNERS is a current member of the organization",
  description:
    "An owner who has left the organization, or a team that no longer exists, cannot review anything. " +
    "Review requests to them go nowhere, and the code they were listed for is effectively unowned.",
  severity: "high",
  category: "ownership",
  dependsOn: ["codeowners-exists"],
  inputs: ["content", "org"],

  async check(ctx) {
    const { path } = ctx.dep<{ path: string }>("codeowners-exists").data;
    const { entries } = parseCodeowners(await ctx.files.read(path));

    const evidence: Array<{ path: string; line: number; detail: string }> = [];
    const known = new Map<string, boolean>();
    for (const entry of entries) {
      for (const owner of entry.owners) {
        // E-mail owners cannot be resolved against the directory by handle; they are left alone.
        if (!owner.startsWith("@")) continue;
        if (!known.has(owner)) known.set(owner, await ctx.org.exists(owner));
        if (!known.get(owner)) evidence.push({ path, line: entry.line, detail: `${owner} is not in the organization` });
      }
    }

    if (evidence.length === 0) return pass();
    const unknown = [...known].filter(([, exists]) => !exists).map(([owner]) => owner);
    return fail({
      message: `${path} names ${unknown.length} owner${unknown.length === 1 ? "" : "s"} not in the organization: ${unknown.join(", ")}`,
      evidence,
      data: { path, unknown },
    });
  },

  async fix(ctx, result) {
    const { path, unknown } = result.data as { path: string; unknown: string[] };
    const affected = new Set(result.evidence.map((item) => item.line));
    const text = await ctx.files.read(path);
    const lines = text.split("\n").map((line, index) => (affected.has(index + 1) ? removeOwnersFromLine(line, unknown) : line));
    ctx.changes.write(path, lines.join("\n"));
    return {
      title: "Remove former members from CODEOWNERS",
      body:
        `These owners in \`${path}\` are no longer members of the organization and cannot review pull requests:\n\n` +
        `${unknown.map((owner) => `- \`${owner}\``).join("\n")}\n\n` +
        "This pull request removes them. If a line is left without an owner, please assign the team that owns that code now.",
    };
  },
});
