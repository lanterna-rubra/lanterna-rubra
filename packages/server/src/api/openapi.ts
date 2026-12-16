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
  return out;
}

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
      parameters: parameters(route),
      responses: {
        [status]: {
          description: status === "202" ? "Accepted" : "OK",
          content: { "application/json": { schema: jsonSchema(route.response) } },
        },
        "400": errorResponse("The request is not valid"),
        "401": errorResponse("No token, or one that is not known"),
        "403": errorResponse("The token may not do this"),
        ...(route.params ? { "404": errorResponse("No such resource") } : {}),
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
      description: "Read the inventory, the catalog and the results of a Lanterna Rubra installation, and ask it to run.",
      license: { name: "MIT", identifier: "MIT" },
    },
    servers: [{ url: "/" }],
    security: [{ bearer: [] }],
    tags: [{ name: "Inventory" }, { name: "Catalog" }, { name: "Results" }, { name: "Operations" }],
    paths,
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "A token configured at deployment (LR_API_TOKENS)." } },
      schemas: { Error: jsonSchema(errorBody) },
    },
  };
}
