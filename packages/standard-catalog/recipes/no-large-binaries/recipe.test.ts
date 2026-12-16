import { testRecipe } from "@lanterna-rubra/sdk/testing";

import recipe from "./recipe.ts";

const megabytes = (n: number) => "x".repeat(Math.round(n * 1024 * 1024));

testRecipe(recipe, {
  "passes when everything is small": { files: { "README.md": "# x", "logo.png": megabytes(0.2) }, expect: "pass" },
  "fails above the default 5 MB, largest first": {
    files: { "README.md": "# x", "dist/app.bin": megabytes(6), "assets/video.mp4": megabytes(7.5) },
    expect: "fail",
    message: "2 files are larger than 5 MB; the largest is assets/video.mp4 (7.5 MB)",
    evidence: [
      { path: "assets/video.mp4", detail: "7.5 MB" },
      { path: "dist/app.bin", detail: "6.0 MB" },
    ],
  },
  "the limit is a parameter": {
    files: { "data.csv": megabytes(1.5) },
    expect: "fail",
    params: { maxSizeMb: 1 },
    message: "1 file is larger than 1 MB; the largest is data.csv (1.5 MB)",
  },
  "an invalid limit is rejected before the check runs": { files: {}, expect: "error", params: { maxSizeMb: -1 } },
});
