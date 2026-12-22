/**
 * Where an entry of a provider's archive may be written. Shared by the providers, so that a
 * path that leaves the repository is refused the same way whatever the archive's format.
 */
export type Placement = { path: string } | { skip: string } | { wrapper: true };

/** Where an archive entry goes: a path inside the destination, nowhere (and why), or the wrapping directory itself. */
export function placeEntry(raw: string, strip: number): Placement {
  const slashed = raw.replaceAll("\\", "/");
  const segments = slashed.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (raw.includes("\0") || slashed.startsWith("/") || segments.includes("..")) return { skip: "path leaves the repository" };
  const kept = segments.slice(strip);
  if (kept.length === 0) return { wrapper: true };
  // The repository's own metadata directory is never part of its content.
  if (kept[0] === ".git") return { skip: "repository metadata" };
  return { path: kept.join("/") };
}

/** A relative, normalized path that stays inside the destination; undefined when it would not. */
export function safeRelativePath(raw: string, strip: number): string | undefined {
  const placement = placeEntry(raw, strip);
  return "path" in placement ? placement.path : undefined;
}
