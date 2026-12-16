import { readFile } from "node:fs/promises";
import { join } from "node:path";

import Handlebars from "handlebars";

import { TemplateError } from "./errors.ts";
import { normalizeRepoPath } from "./paths.ts";

export interface TemplateSource {
  get(name: string): Promise<string | undefined>;
}

/** Template names are relative to the templates directory; a leading `templates/` is tolerated. */
function normalizeTemplateName(name: string): string {
  try {
    return normalizeRepoPath(name).replace(/^templates\//, "");
  } catch (error) {
    throw new TemplateError(`Invalid template name ${JSON.stringify(name)}: ${(error as Error).message}`);
  }
}

export function directoryTemplates(dir: string): TemplateSource {
  return {
    async get(name) {
      try {
        return await readFile(join(dir, normalizeTemplateName(name)), "utf8");
      } catch {
        return undefined;
      }
    },
  };
}

export function mapTemplates(templates: Record<string, string>): TemplateSource {
  return {
    async get(name) {
      return templates[normalizeTemplateName(name)];
    },
  };
}

/** The first source that has the template wins, so an organization can override a built-in one. */
export function chainTemplates(...sources: Array<TemplateSource | undefined>): TemplateSource {
  return {
    async get(name) {
      for (const source of sources) {
        const found = await source?.get(name);
        if (found !== undefined) return found;
      }
      return undefined;
    },
  };
}

/** Render a template. A missing template or a missing variable is an error, never an empty string. */
export async function renderTemplate(
  source: TemplateSource | undefined,
  name: string,
  vars: Record<string, unknown> = {},
): Promise<string> {
  const text = await source?.get(name);
  if (text === undefined) throw new TemplateError(`Template not found: ${normalizeTemplateName(name)}`);
  try {
    // noEscape: templates produce repository files, not HTML.
    return Handlebars.compile(text, { strict: true, noEscape: true })(vars);
  } catch (error) {
    throw new TemplateError(`Template ${name}: ${(error as Error).message}`);
  }
}
