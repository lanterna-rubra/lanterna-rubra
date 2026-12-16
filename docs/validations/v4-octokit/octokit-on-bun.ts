/**
 * V4 (Octokit part) — Octokit on Bun, against a local stand-in for the GitHub API.
 *
 * Exercises the paths the GitHub provider will lean on during a nightly run: cursor-paged
 * GraphQL, Link-header-paged REST, concurrent requests, and retry after a secondary rate limit.
 * It does not talk to github.com; what it validates is the client library on Bun's runtime
 * (fetch, streams, timers), not GitHub itself.
 *
 *   cd docs/validations/v4-octokit && bun install && bun run octokit-on-bun.ts
 */
import { Octokit } from "octokit";

const REPOS = 5_000;
const PAGE = 100;
const repo = (n: number) => ({ id: n, name: `repo-${n}`, nameWithOwner: `acme/repo-${n}`, pushedAt: "2026-01-01T00:00:00Z" });

let requests = 0;
let rateLimited = 0;
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    requests++;
    const url = new URL(request.url);

    if (url.pathname === "/graphql") {
      const { variables } = (await request.json()) as { variables: { cursor?: string | null } };
      const start = variables.cursor ? Number(variables.cursor) : 0;
      const end = Math.min(start + PAGE, REPOS);
      return Response.json({
        data: {
          organization: {
            repositories: {
              nodes: Array.from({ length: end - start }, (_, i) => repo(start + i)),
              pageInfo: { hasNextPage: end < REPOS, endCursor: String(end) },
            },
          },
        },
      });
    }

    if (url.pathname === "/orgs/acme/repos") {
      const page = Number(url.searchParams.get("page") ?? "1");
      // Every 20th page answers once with a secondary rate limit, as GitHub does under load.
      if (page % 20 === 0 && !url.searchParams.has("retried") && request.headers.get("x-attempt") !== "2" && rateLimited < 2) {
        rateLimited++;
        return Response.json({ message: "You have exceeded a secondary rate limit" }, { status: 403, headers: { "retry-after": "1" } });
      }
      const start = (page - 1) * PAGE;
      const end = Math.min(start + PAGE, REPOS);
      const headers = new Headers({
        "x-ratelimit-limit": "5000",
        "x-ratelimit-remaining": "4000",
        "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
      });
      if (end < REPOS) headers.set("link", `<${url.origin}/orgs/acme/repos?per_page=${PAGE}&page=${page + 1}>; rel="next"`);
      return Response.json(
        Array.from({ length: end - start }, (_, i) => repo(start + i)),
        { headers },
      );
    }

    const file = /^\/repos\/acme\/(repo-\d+)\/contents\/README\.md$/.exec(url.pathname);
    if (file) return Response.json({ type: "file", encoding: "base64", content: btoa(`# ${file[1]}\n`) });
    return Response.json({ message: "Not Found" }, { status: 404 });
  },
});

let retries = 0;
const octokit = new Octokit({
  auth: "not-a-real-token",
  baseUrl: server.url.origin,
  throttle: {
    onRateLimit: () => true,
    onSecondaryRateLimit: (_retryAfter: number, _options: unknown, _octokit: unknown, retryCount: number) => {
      retries++;
      return retryCount < 2;
    },
  },
});

const time = async <T>(label: string, work: () => Promise<T>): Promise<T> => {
  const start = performance.now();
  const result = await work();
  console.log(`${label.padEnd(46)} ${(performance.now() - start).toFixed(0).padStart(6)} ms`);
  return result;
};

const viaGraphql = await time(`GraphQL, cursor-paged: ${REPOS} repositories`, async () => {
  const result = await octokit.graphql.paginate<{ organization: { repositories: { nodes: Array<{ name: string }> } } }>(
    `query ($org: String!, $cursor: String) {
       organization(login: $org) {
         repositories(first: 100, after: $cursor) { nodes { id name nameWithOwner pushedAt } pageInfo { hasNextPage endCursor } }
       }
     }`,
    { org: "acme" },
  );
  return result.organization.repositories.nodes;
});

const viaRest = await time(`REST, Link-paged: ${REPOS} repositories`, () =>
  octokit.paginate("GET /orgs/{org}/repos", { org: "acme", per_page: PAGE }),
);

const contents = await time("REST, 2000 content requests, 50 at a time", async () => {
  const names = viaGraphql.slice(0, 2_000).map((r) => r.name);
  const out: string[] = [];
  for (let i = 0; i < names.length; i += 50) {
    const batch = await Promise.all(
      names.slice(i, i + 50).map((name) => octokit.rest.repos.getContent({ owner: "acme", repo: name, path: "README.md" })),
    );
    for (const response of batch) out.push(atob((response.data as { content: string }).content));
  }
  return out;
});

const missing = await octokit.rest.repos.getContent({ owner: "acme", repo: "nope", path: "x" }).then(
  () => "no error",
  (error: { status?: number }) => `status ${error.status}`,
);

await server.stop(true);

const checks: Array<[string, boolean]> = [
  [`GraphQL returned all ${REPOS} repositories, in order`, viaGraphql.length === REPOS && viaGraphql.at(-1)?.name === `repo-${REPOS - 1}`],
  [`REST returned all ${REPOS} repositories`, viaRest.length === REPOS && new Set(viaRest.map((r) => r.id)).size === REPOS],
  ["content requests decoded correctly", contents.length === 2_000 && contents[1_999] === "# repo-1999\n"],
  [`secondary rate limits were retried (${rateLimited} served, ${retries} retried)`, rateLimited > 0 && retries === rateLimited],
  [`a 404 surfaces as a typed error (${missing})`, missing === "status 404"],
];
console.log(`\n${requests} HTTP requests, Bun ${Bun.version}`);
for (const [label, ok] of checks) console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
if (checks.some(([, ok]) => !ok)) process.exit(1);
