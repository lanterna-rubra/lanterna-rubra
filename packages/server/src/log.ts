import { type Mask, redactValue } from "@lanterna-rubra/core";

import { activeContext } from "./telemetry/trace.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  /** A logger that adds the given fields to every line. */
  child(fields: Record<string, unknown>): Logger;
}

export interface LoggerOptions {
  level?: LogLevel;
  write?(line: string): void;
  fields?: Record<string, unknown>;
  /** A mask of the secrets handed to recipes: their values are written to no line. */
  mask?: Mask;
}

/**
 * Structured logs: one JSON object per line, with whatever identifies the work — run, job,
 * repository, recipe — as fields, and the trace and span it was written within, where there is
 * one. Everything passes through the redactor before it is written.
 */
export function createLogger(options: LoggerOptions = {}): Logger {
  const threshold = ORDER[options.level ?? "info"];
  const write = options.write ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const base = options.fields ?? {};
  const emit = (level: LogLevel) => (message: string, fields?: Record<string, unknown>) => {
    if (ORDER[level] < threshold) return;
    let line: string;
    try {
      // A line written within a span names it: a trace leads to its lines, and a line to its trace.
      const span = activeContext();
      const within = span ? { trace: span.traceId, span: span.spanId } : undefined;
      line = JSON.stringify(redactValue({ time: new Date().toISOString(), level, message, ...base, ...within, ...fields }, options.mask));
    } catch {
      line = JSON.stringify({ time: new Date().toISOString(), level, message: String(message) });
    }
    write(line);
  };
  return {
    debug: emit("debug"),
    info: emit("info"),
    warn: emit("warn"),
    error: emit("error"),
    child: (fields) => createLogger({ ...options, fields: { ...base, ...fields } }),
  };
}

export const silentLogger: Logger = createLogger({ write: () => {} });

/** A logger that keeps its lines, for tests. */
export function memoryLogger(level: LogLevel = "debug"): { log: Logger; lines: Array<Record<string, unknown>> } {
  const lines: Array<Record<string, unknown>> = [];
  return { log: createLogger({ level, write: (line) => void lines.push(JSON.parse(line)) }), lines };
}
