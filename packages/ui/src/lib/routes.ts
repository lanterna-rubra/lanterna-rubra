/** The pages of the UI, and which address shows which. */

export type Route =
  | { name: "overview" }
  | { name: "group"; dimension: string; value: string }
  | { name: "repositories" }
  | { name: "repository"; id: number }
  | { name: "fix"; repositoryId: number; recipeId: string }
  | { name: "recipes" }
  | { name: "recipe"; id: string }
  | { name: "findings" }
  | { name: "exemptions" }
  | { name: "fixes" }
  | { name: "remediation" }
  | { name: "campaign"; id: number }
  | { name: "runs" }
  | { name: "run"; id: number }
  | { name: "tokens" }
  | { name: "sign-in" }
  | { name: "not-found" };

const decode = (part: string): string | undefined => {
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
};

export function matchRoute(pathname: string): Route {
  const parts = pathname.split("/").filter((part) => part !== "");
  const decoded = parts.map(decode);
  if (decoded.includes(undefined)) return { name: "not-found" };
  const [first, second, third] = decoded as string[];
  const id = (value: string | undefined) => (value !== undefined && /^[1-9]\d{0,14}$/.test(value) ? Number(value) : undefined);
  switch (parts.length) {
    case 0:
      return { name: "overview" };
    case 1:
      if (
        first === "repositories" ||
        first === "recipes" ||
        first === "findings" ||
        first === "exemptions" ||
        first === "fixes" ||
        first === "remediation" ||
        first === "runs" ||
        first === "tokens"
      )
        return { name: first };
      if (first === "sign-in") return { name: "sign-in" };
      break;
    case 2: {
      const number = id(second);
      if (first === "repositories" && number !== undefined) return { name: "repository", id: number };
      if (first === "runs" && number !== undefined) return { name: "run", id: number };
      if (first === "campaigns" && number !== undefined) return { name: "campaign", id: number };
      if (first === "recipes" && second !== undefined) return { name: "recipe", id: second };
      break;
    }
    case 4: {
      const number = id(second);
      const [, , , fourth] = decoded as string[];
      if (
        first === "repositories" &&
        number !== undefined &&
        third === "fixes" &&
        fourth !== undefined &&
        // A recipe of the control repo, or a package's: its namespace, a dot, and its id.
        /^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)?$/.test(fourth)
      )
        return { name: "fix", repositoryId: number, recipeId: fourth };
      break;
    }
    case 3:
      if (first === "groups" && second !== undefined && third !== undefined) return { name: "group", dimension: second, value: third };
      break;
  }
  return { name: "not-found" };
}

/** The address of a page. */
export function hrefOf(route: Route): string {
  switch (route.name) {
    case "overview":
      return "/";
    case "group":
      return `/groups/${encodeURIComponent(route.dimension)}/${encodeURIComponent(route.value)}`;
    case "repository":
      return `/repositories/${route.id}`;
    case "fix":
      return `/repositories/${route.repositoryId}/fixes/${encodeURIComponent(route.recipeId)}`;
    case "recipe":
      return `/recipes/${encodeURIComponent(route.id)}`;
    case "run":
      return `/runs/${route.id}`;
    case "campaign":
      return `/campaigns/${route.id}`;
    case "not-found":
      return "/";
    default:
      return `/${route.name}`;
  }
}

/** Which entry of the navigation a page belongs under. */
export function sectionOf(
  route: Route,
): "overview" | "repositories" | "recipes" | "findings" | "exemptions" | "fixes" | "remediation" | "runs" | "tokens" | undefined {
  switch (route.name) {
    case "overview":
    case "group":
      return "overview";
    case "repositories":
    case "repository":
    case "fix":
      return "repositories";
    case "recipes":
    case "recipe":
      return "recipes";
    case "findings":
      return "findings";
    case "exemptions":
      return "exemptions";
    case "fixes":
      return "fixes";
    case "remediation":
    case "campaign":
      return "remediation";
    case "runs":
    case "run":
      return "runs";
    case "tokens":
      return "tokens";
    default:
      return undefined;
  }
}

/**
 * Where to go after signing in: the page that was asked for, if it is a page of this site.
 * Never another site, and never the sign-in page itself.
 */
export function returnPath(value: string | null | undefined): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.includes("\\") || value.startsWith("/sign-in")) return "/";
  return value;
}
