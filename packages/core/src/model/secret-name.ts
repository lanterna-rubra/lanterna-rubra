const NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
/** How an environment says that a value is in a file. */
export const SECRET_FILE_SUFFIX = "_FILE";

/**
 * Why a name cannot be a secret's, or undefined when it can. Upper-case letters, digits and
 * underscores, as an environment variable is named; and not ending in `_FILE`, which is how the
 * environment says that a value is in a file.
 */
export function secretNameProblem(name: string): string | undefined {
  if (!NAME_PATTERN.test(name)) return "must be upper-case letters, digits and underscores, starting with a letter, at most 64 characters";
  if (name.endsWith(SECRET_FILE_SUFFIX)) return `must not end in ${SECRET_FILE_SUFFIX}`;
  return undefined;
}
