import { testRecipe } from "@lanterna-rubra/sdk/testing";

import recipe from "./recipe.ts";

const now = "2026-12-01T00:00:00Z";

testRecipe(recipe, {
  "passes when the last push is recent": { settings: { lastPushAt: "2026-11-20T10:00:00Z" }, now, expect: "pass" },
  "passes exactly at the limit": { settings: { lastPushAt: "2025-12-01T00:00:00Z" }, now, expect: "pass" },
  "fails after a year of silence": {
    settings: { lastPushAt: "2025-06-01T00:00:00Z" },
    now,
    expect: "fail",
    message: /^No push for 548 days \(the limit is 365\)/,
    evidence: [{ detail: "last push: 2025-06-01" }],
  },
  "the limit is a parameter": { settings: { lastPushAt: "2026-10-01T00:00:00Z" }, now, params: { maxAgeDays: 30 }, expect: "fail" },
  "fails when nothing was ever pushed": { settings: {}, now, expect: "fail", message: /^The provider reports no push/ },
  "an unreadable date is an error, not a verdict": { settings: { lastPushAt: "yesterday" }, now, expect: "error" },
});
