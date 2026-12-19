export interface CodeownersEntry {
  /** 1-based line number in the file. */
  line: number;
  pattern: string;
  /** Owners as written: `@user`, `@org/team` or an e-mail address. May be empty. */
  owners: string[];
}

export interface CodeownersProblem {
  line: number;
  text: string;
  problem: string;
}

export interface Codeowners {
  entries: CodeownersEntry[];
  /** Lines that could not be understood. Parsing never throws. */
  problems: CodeownersProblem[];
}

const USER_OR_TEAM = /^@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/;
// Something, an @, and a name with a dot inside it. The name is read up to its first dot that
// is not its first character, so that a text can be matched in one way only: with the dot left
// free on both sides, a long run of dots took time that grows with the square of its length.
const EMAIL = /^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/;

export function isValidOwner(owner: string): boolean {
  return USER_OR_TEAM.test(owner) || EMAIL.test(owner);
}

/** Split on unescaped whitespace, and stop at an unescaped `#`. */
function tokenize(line: string): string[] {
  const tokens: string[] = [];
  let current = "";
  for (let i = 0; i < line.length; i++) {
    const char = line[i] as string;
    if (char === "\\" && i + 1 < line.length) {
      current += char + line[i + 1];
      i++;
    } else if (char === "#" && (current === "" || /\s/.test(line[i - 1] ?? " "))) {
      break;
    } else if (/\s/.test(char)) {
      if (current !== "") tokens.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  if (current !== "") tokens.push(current);
  return tokens;
}

/**
 * Parse a CODEOWNERS file.
 *
 * Tolerates comments, inline comments and blank lines. A pattern with no owners is a valid entry
 * (it clears ownership for that path). Malformed lines are reported in `problems`, never thrown.
 */
export function parseCodeowners(text: string): Codeowners {
  const entries: CodeownersEntry[] = [];
  const problems: CodeownersProblem[] = [];

  text.split(/\r?\n/).forEach((raw, index) => {
    const line = index + 1;
    const [pattern, ...owners] = tokenize(raw);
    if (pattern === undefined) return;

    if (pattern.startsWith("@") || EMAIL.test(pattern)) {
      problems.push({ line, text: raw, problem: `the line starts with an owner (${pattern}) instead of a path pattern` });
      return;
    }
    if (pattern.startsWith("!")) {
      problems.push({ line, text: raw, problem: "negated patterns (!) are not supported in CODEOWNERS" });
      return;
    }
    const invalid = owners.filter((owner) => !isValidOwner(owner));
    if (invalid.length > 0) {
      problems.push({
        line,
        text: raw,
        problem: `invalid owner${invalid.length > 1 ? "s" : ""} ${invalid.join(", ")}: expected @user, @org/team or an e-mail address`,
      });
      return;
    }
    entries.push({ line, pattern, owners });
  });

  return { entries, problems };
}
