import pkg from "../package.json" with { type: "json" };

/** Version of `lr`, which is the version of the engine it carries and of the recipe SDK beside it. */
export const VERSION: string = pkg.version;
