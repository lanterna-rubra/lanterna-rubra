/** Engine errors carry a stable `name`, so they survive a serializing transport boundary. */
export class EngineError extends Error {
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
  }
}

export class PathError extends EngineError {
  constructor(message: string) {
    super("PathError", message);
  }
}

export class FileNotFoundError extends EngineError {
  constructor(path: string) {
    super("FileNotFoundError", `File not found: ${path}`);
  }
}

export class FileTooLargeError extends EngineError {
  constructor(path: string, size: number, limit: number) {
    super("FileTooLargeError", `File ${path} is ${size} bytes, above the ${limit}-byte read limit`);
  }
}

export class InputUnavailableError extends EngineError {
  constructor(input: string) {
    super("InputUnavailableError", `The "${input}" input is not available in this environment`);
  }
}

export class NetworkDeniedError extends EngineError {
  constructor(host: string, allowed: string[]) {
    super(
      "NetworkDeniedError",
      `Request to ${host} denied: the recipe declares ${allowed.length ? `network: [${allowed.join(", ")}]` : "no network hosts"}`,
    );
  }
}

// The names and the wording of these two are chosen so that the redactor, which masks what
// follows a word like "secret" and a colon, leaves them readable.
export class NotDeclaredError extends EngineError {
  constructor(name: string, declared: readonly string[]) {
    super(
      "NotDeclaredError",
      `The secret ${JSON.stringify(name)} was asked for, and the recipe declares ${declared.length ? `only ${declared.join(", ")}` : "no secrets"}`,
    );
  }
}

export class NotSetError extends EngineError {
  constructor(name: string) {
    super("NotSetError", `The secret "${name}" is not set in this environment`);
  }
}

export class ChangeSetError extends EngineError {
  constructor(message: string) {
    super("ChangeSetError", message);
  }
}

export class TemplateError extends EngineError {
  constructor(message: string) {
    super("TemplateError", message);
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.name && error.name !== "Error" ? `${error.name}: ${error.message}` : error.message;
  return String(error);
}
