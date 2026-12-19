import { parse as parseYaml } from "yaml";

import type { ChangeOperation } from "./changes.ts";
import { EngineError } from "./errors.ts";
import type {
  CheckContext,
  DependencyResult,
  FileEntry,
  FilesApi,
  FixContext,
  HttpResponse,
  NormalizedSettings,
  RepoInfo,
  Team,
} from "./model/index.ts";
import { isGlob, matchGlob, normalizeRepoDir, normalizeRepoPath } from "./paths.ts";
import type { ContextTransport } from "./transport.ts";

export interface LogEntry {
  level: "debug" | "info" | "warn";
  message: string;
  fields?: Record<string, unknown>;
}

/** Everything a recipe is handed up front. Plain data. */
export interface EvaluationPayload {
  repo: RepoInfo;
  params: unknown;
  deps: Record<string, DependencyResult>;
  /** ISO timestamp of the evaluation. */
  now: string;
}

function createFiles(transport: ContextTransport): FilesApi {
  let index: Promise<FileEntry[]> | undefined;
  const all = () => {
    index ??= transport.call("files.list", []) as Promise<FileEntry[]>;
    return index;
  };
  const paths = async () => (await all()).map((entry) => entry.path);

  // async, so that an invalid path is a rejection like every other failure, not a synchronous throw.
  const read = async (path: string) => (await transport.call("files.read", [normalizeRepoPath(path)])) as string;

  return {
    async exists(path) {
      if (isGlob(path)) return matchGlob(path, await paths()).length > 0;
      const target = normalizeRepoDir(path);
      if (target === "") return true;
      return (await paths()).some((file) => file === target || file.startsWith(`${target}/`));
    },
    read,
    async readJson<T>(path: string) {
      const text = await read(path);
      try {
        return JSON.parse(text) as T;
      } catch (error) {
        throw new EngineError("ParseError", `${path} is not valid JSON: ${(error as Error).message}`);
      }
    },
    async readYaml<T>(path: string) {
      const text = await read(path);
      try {
        return parseYaml(text) as T;
      } catch (error) {
        throw new EngineError("ParseError", `${path} is not valid YAML: ${(error as Error).message}`);
      }
    },
    async glob(patterns) {
      const files = await paths();
      const matched = new Set<string>();
      for (const pattern of Array.isArray(patterns) ? patterns : [patterns]) {
        for (const path of matchGlob(pattern, files)) matched.add(path);
      }
      return [...matched].sort();
    },
    async list(dir) {
      const prefix = normalizeRepoDir(dir);
      const entries = await all();
      return prefix === "" ? entries : entries.filter((entry) => entry.path.startsWith(`${prefix}/`));
    },
  };
}

/** The recipe-facing context: a thin facade over plain data and a transport. */
export function createCheckContext(
  payload: EvaluationPayload,
  transport: ContextTransport,
  logs: LogEntry[],
  dependsOn: readonly string[],
): CheckContext<unknown> {
  const log = (level: LogEntry["level"]) => (message: string, fields?: Record<string, unknown>) => {
    logs.push(fields === undefined ? { level, message: String(message) } : { level, message: String(message), fields });
  };
  return {
    repo: payload.repo,
    params: payload.params,
    files: createFiles(transport),
    settings: { get: () => transport.call("settings.get", []) as Promise<NormalizedSettings> },
    org: {
      exists: (handle) => transport.call("org.exists", [handle]) as Promise<boolean>,
      team: (slug) => transport.call("org.team", [slug]) as Promise<Team | null>,
      members: (team) => transport.call("org.members", [team]) as Promise<string[]>,
    },
    http: {
      async fetch(url, init) {
        const raw = (await transport.call("http.fetch", [url, init ?? {}])) as {
          status: number;
          ok: boolean;
          headers: Record<string, string>;
          body: string;
        };
        const response: HttpResponse = {
          status: raw.status,
          ok: raw.ok,
          headers: raw.headers,
          text: async () => raw.body,
          json: async <T>() => JSON.parse(raw.body) as T,
        };
        return response;
      },
    },
    secrets: { get: (name) => transport.call("secrets.get", [name]) as Promise<string> },
    log: { debug: log("debug"), info: log("info"), warn: log("warn") },
    clock: { now: () => new Date(payload.now) },
    dep(id) {
      if (!dependsOn.includes(id)) {
        throw new EngineError("DependencyError", `ctx.dep("${id}") was called, but "${id}" is not listed in this recipe's dependsOn`);
      }
      // The data shape is the dependency's own contract.
      return payload.deps[id] as DependencyResult<any>;
    },
  };
}

export function createFixContext(
  payload: EvaluationPayload,
  transport: ContextTransport,
  logs: LogEntry[],
  dependsOn: readonly string[],
  operations: ChangeOperation[],
): FixContext<unknown> {
  return {
    ...createCheckContext(payload, transport, logs, dependsOn),
    changes: {
      write: (path, content) => void operations.push({ op: "write", path, content }),
      delete: (path) => void operations.push({ op: "delete", path }),
      move: (from, to) => void operations.push({ op: "move", from, to }),
    },
    templates: {
      render: (name, vars) => transport.call("templates.render", [name, vars ?? {}]) as Promise<string>,
    },
  };
}
