import { defineRecipe, fail, pass, z } from "@lanterna-rubra/sdk";

const DAY_MS = 86_400_000;

/**
 * Flags repositories nobody has pushed to for a long time. Such a repository is either finished
 * and should be archived, or abandoned and should be owned by someone again.
 */
export default defineRecipe({
  id: "recently-active",
  version: "1.0.0",
  title: "Repository has recent activity",
  description:
    "A repository with no push for a long time is either finished, and should be archived so that it stops being evaluated and maintained, or abandoned, and needs an owner. Either way someone should decide.",
  severity: "low",
  category: "lifecycle",
  // The result depends on today's date as much as on the repository, so it is re-evaluated daily.
  inputs: ["settings", "clock"],
  params: z.object({
    maxAgeDays: z.number().int().positive().default(365).describe("Days without a push after which a repository counts as inactive."),
  }),

  async check(ctx) {
    const { lastPushAt } = await ctx.settings.get();
    if (lastPushAt === undefined) {
      return fail({ message: "The provider reports no push to this repository at all.", evidence: [] });
    }
    const pushed = Date.parse(lastPushAt);
    if (Number.isNaN(pushed)) throw new Error(`lastPushAt is not a date: ${lastPushAt}`);
    const ageDays = Math.floor((ctx.clock.now().getTime() - pushed) / DAY_MS);
    if (ageDays <= ctx.params.maxAgeDays) return pass({ data: { ageDays } });
    return fail({
      message: `No push for ${ageDays} days (the limit is ${ctx.params.maxAgeDays}). Archive the repository if it is finished, or give it an owner.`,
      evidence: [{ detail: `last push: ${lastPushAt.slice(0, 10)}` }],
      data: { ageDays },
    });
  },
});
