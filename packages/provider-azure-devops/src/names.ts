import { ProviderError } from "@lanterna-rubra/core";

const enc = encodeURIComponent;

/** The two parts of a repository's full name: its project, and its own name. */
export function splitFullName(fullName: string): { project: string; name: string } {
  const slash = fullName.indexOf("/");
  if (slash <= 0 || slash === fullName.length - 1) throw new ProviderError(`"${fullName}" is not <project>/<repository>`);
  return { project: fullName.slice(0, slash), name: fullName.slice(slash + 1) };
}

/** The address of a repository's part of the Git API, under the organization. */
export function repositoryPath(fullName: string): string {
  const { project, name } = splitFullName(fullName);
  return `/${enc(project)}/_apis/git/repositories/${enc(name)}`;
}
