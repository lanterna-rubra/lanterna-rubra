import manifest from "../package.json" with { type: "json" };

/** Version of the engine. Part of every catalog version's key: an upgrade re-evaluates everything. */
export const ENGINE_VERSION: string = manifest.version;
