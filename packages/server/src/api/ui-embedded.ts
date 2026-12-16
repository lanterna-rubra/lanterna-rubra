import { builtUi } from "./ui-macro.ts" with { type: "macro" };

/** The web UI this build carries, by served path. Empty when it was built without one: `bun run build:ui`. */
export const embeddedUi: Record<string, string> = builtUi();
