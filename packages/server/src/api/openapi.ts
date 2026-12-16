import { PERMISSIONS } from "@lanterna-rubra/core";
import { z } from "zod";

import { ENGINE_VERSION } from "../version.ts";
import { type Route, routes } from "./routes.ts";
import { errorBody } from "./schemas.ts";

const jsonSchema = (schema: z.ZodType, io: "input" | "output" = "output") => {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, { io, unrepresentable: "any" }) as Record<string, unknown>;
  return rest;
};

function parameters(route: Route): unknown[] {
  const out: unknown[] = [];
  for (const [place, schema] of [
    ["path", route.params],
    ["query", route.query],
  ] as const) {
    if (!schema) continue;
    const described = jsonSchema(schema, "input") as { properties?: Record<string, Record<string, unknown>>; required?: string[] };
    for (const [name, property] of Object.entries(described.properties ?? {})) {
      const { description, ...rest } = property;
      out.push({
        name,
        in: place,
        required: place === "path" || (described.required ?? []).includes(name),
        ...(description === undefined ? {} : { description }),
        schema: rest,
      });
    }
  }
  if (isList(route)) {
    out.push({
      name: "format",
      in: "query",
      required: false,
      description: "`csv` for the same list as CSV, one row per item; the cursor of the next page is then in the `x-next-cursor` header.",
      schema: { type: "string", enum: ["json", "csv"] },
    });
  }
  return out;
}

/** A route that answers with a page of items; each of those is also available as CSV. */
const isList = (route: Route): boolean => (route.response as { shape?: Record<string, unknown> }).shape?.items !== undefined;

const errorResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
});

/** The OpenAPI description of the API, generated from the route table the server itself uses. */
export function openApiDocument(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of routes) {
    const status = String(route.status ?? 200);
    const operation: Record<string, unknown> = {
      operationId: `${route.method}${route.path.replace(/[{}]/g, "").replace(/[/-]+(\w)/g, (_match, letter: string) => letter.toUpperCase())}`,
      summary: route.summary,
      tags: [route.tag],
      "x-permission": route.permission,
      parameters: parameters(route),
      responses: {
        [status]: {
          description: status === "202" ? "Accepted" : "OK",
          content: {
            "application/json": { schema: jsonSchema(route.response) },
            ...(isList(route) ? { "text/csv": { schema: { type: "string" } } } : {}),
          },
          ...(isList(route)
            ? {
                headers: {
                  "x-next-cursor": { description: "With CSV: the cursor of the next page, when there is one.", schema: { type: "string" } },
                },
              }
            : {}),
        },
        "400": errorResponse("The request is not valid"),
        "401": errorResponse("No token, or one that is not known"),
        "403": errorResponse(`Not permitted: this needs ${route.permission}`),
        ...(route.params ? { "404": errorResponse("No such resource, or none the caller may see") } : {}),
      },
    };
    if (route.body)
      operation.requestBody = { required: false, content: { "application/json": { schema: jsonSchema(route.body, "input") } } };
    const path = `/api/v1${route.path}`;
    paths[path] = { ...paths[path], [route.method]: operation };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "Lanterna Rubra API",
      version: ENGINE_VERSION,
      description:
        "Read the inventory, the catalog, the policies, the results, the scores and their history of a Lanterna Rubra installation, and ask it to run.",
      license: { name: "MIT", identifier: "MIT" },
    },
    servers: [{ url: "/" }],
    security: [{ bearer: [] }],
    // What can be granted and asked for; every operation names one of these as `x-permission`.
    "x-permissions": PERMISSIONS,
    tags: [
      { name: "Inventory" },
      { name: "Catalog" },
      { name: "Policies" },
      { name: "Results" },
      { name: "Scores" },
      { name: "Operations" },
    ],
    paths,
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "A token configured at deployment (LR_API_TOKENS)." } },
      schemas: { Error: jsonSchema(errorBody) },
    },
  };
}
