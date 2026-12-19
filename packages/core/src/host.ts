import type { ContentSource } from "./content/types.ts";
import { EngineError, InputUnavailableError, NetworkDeniedError, NotDeclaredError, NotSetError } from "./errors.ts";
import type { HttpRequestInit, NormalizedSettings, Team } from "./model/index.ts";
import type { Secrets } from "./secrets.ts";
import { renderTemplate, type TemplateSource } from "./templates.ts";
import type { ContextTransport } from "./transport.ts";

/** Organization members and teams, as supplied by a provider (or by a test or `--context`). */
export interface OrgDirectory {
  members: string[];
  teams?: Record<string, string[]>;
}

export interface HostOptions {
  content: ContentSource;
  settings?: NormalizedSettings;
  org?: OrgDirectory;
  templates?: TemplateSource;
  /** The recipe's declared `network` allow-list. */
  network: string[];
  /** Whether outbound requests are permitted at all in this environment. */
  networkEnabled: boolean;
  /** The secrets the recipe declares, and the values this environment holds — of which it is handed the declared ones alone. */
  secrets?: { declared: readonly string[]; values: Secrets };
  fetch?: typeof fetch;
}

function normalizeHandle(handle: string): string {
  return handle.trim().replace(/^@/, "").toLowerCase();
}

function findTeam(org: OrgDirectory, slug: string): Team | null {
  const wanted = normalizeHandle(slug);
  // Accept both "team" and "org/team".
  const short = wanted.includes("/") ? wanted.slice(wanted.lastIndexOf("/") + 1) : wanted;
  for (const [name, members] of Object.entries(org.teams ?? {})) {
    const key = name.toLowerCase();
    if (key === wanted || key === short) return { slug: name, members: [...members] };
  }
  return null;
}

export function hostAllowed(host: string, allowList: readonly string[]): boolean {
  const target = host.toLowerCase();
  const hostname = target.replace(/:\d+$/, "");
  return allowList.some((entry) => {
    const allowed = entry.toLowerCase();
    if (allowed.startsWith("*.")) return hostname.endsWith(allowed.slice(1));
    return allowed === target || allowed === hostname;
  });
}

/**
 * The trusted side of the context: performs the actual file reads, directory lookups and HTTP
 * requests on behalf of a recipe, and enforces what the recipe is allowed to reach.
 */
export function createHost(options: HostOptions): ContextTransport {
  const requireOrg = (): OrgDirectory => {
    if (!options.org) throw new InputUnavailableError("org");
    return options.org;
  };

  const handlers: Record<string, (args: unknown[]) => Promise<unknown>> = {
    "files.list": () => options.content.list(),
    "files.read": ([path]) => options.content.read(path as string),

    "settings.get": async () => {
      if (!options.settings) throw new InputUnavailableError("settings");
      return options.settings;
    },

    "org.exists": async ([handle]) => {
      const org = requireOrg();
      const wanted = normalizeHandle(handle as string);
      return org.members.some((member) => member.toLowerCase() === wanted) || findTeam(org, wanted) !== null;
    },
    "org.team": async ([slug]) => findTeam(requireOrg(), slug as string),
    "org.members": async ([team]) => findTeam(requireOrg(), team as string)?.members ?? [],

    "templates.render": ([name, vars]) => renderTemplate(options.templates, name as string, (vars as Record<string, unknown>) ?? {}),

    "secrets.get": async ([name]) => {
      const declared = options.secrets?.declared ?? [];
      // What the recipe declared is checked before anything is looked up.
      if (typeof name !== "string" || !declared.includes(name)) throw new NotDeclaredError(String(name), declared);
      const values = options.secrets?.values ?? {};
      if (!Object.hasOwn(values, name)) throw new NotSetError(name);
      return values[name];
    },

    "http.fetch": async ([rawUrl, rawInit]) => {
      let url: URL;
      try {
        url = new URL(rawUrl as string);
      } catch {
        throw new EngineError("TypeError", `Invalid URL: ${String(rawUrl)}`);
      }
      if (url.protocol !== "https:" && url.protocol !== "http:") {
        throw new NetworkDeniedError(`${url.protocol}//${url.host}`, options.network);
      }
      // The allow-list is checked before anything touches the network.
      if (!hostAllowed(url.host, options.network)) throw new NetworkDeniedError(url.host, options.network);
      if (!options.networkEnabled) throw new InputUnavailableError("external");
      const init = (rawInit ?? {}) as HttpRequestInit;
      const response = await (options.fetch ?? fetch)(url, {
        method: init.method ?? "GET",
        headers: init.headers,
        body: init.body,
        redirect: "error",
      });
      return {
        status: response.status,
        ok: response.ok,
        headers: Object.fromEntries(response.headers.entries()),
        body: await response.text(),
      };
    },
  };

  return {
    async call(method, args) {
      const handler = handlers[method];
      if (!handler) throw new EngineError("UnknownMethodError", `Unknown context method: ${method}`);
      return handler(args);
    },
  };
}
