// Minimal structured logger: one JSON line per event on stderr. Callers never pass tokens or prompts; common token
// patterns in every string value (provider stderr inside an error, for example) are redacted anyway (R-20). Redaction
// runs on the values before JSON encoding: in the encoded line a token after a newline reads `\nghp_…`, which a
// word-boundary pattern would miss (S5).
import { redactSecrets } from "./redact.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

const ORDER: Readonly<Record<LogLevel, number>> = { debug: 0, info: 1, warn: 2, error: 3 };

/** `value` with errors described and every string redacted, nested arrays and objects included. */
function describe(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (depth > 8 || value === null || typeof value !== "object") return value;
  if (value instanceof Error) {
    const cause = value.cause === undefined ? {} : { cause: describe(value.cause, depth + 1) };
    return { name: value.name, message: redactSecrets(value.message), ...cause };
  }
  if (Array.isArray(value)) return value.map((item: unknown) => describe(item, depth + 1));
  const proto: unknown = Object.getPrototypeOf(value);
  // Other objects (dates, URLs) keep their own JSON form.
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) out[key] = describe(item, depth + 1);
  return out;
}

export function createLogger(minimum: LogLevel = "info", write: (line: string) => void = (line) => process.stderr.write(line)): Logger {
  const emit = (level: LogLevel, event: string, fields: Record<string, unknown> = {}) => {
    if (ORDER[level] < ORDER[minimum]) return;
    const body: Record<string, unknown> = { time: new Date().toISOString(), level, event };
    for (const [key, value] of Object.entries(fields)) body[key] = describe(value);
    write(`${JSON.stringify(body)}\n`);
  };
  return {
    debug: (event, fields) => emit("debug", event, fields),
    info: (event, fields) => emit("info", event, fields),
    warn: (event, fields) => emit("warn", event, fields),
    error: (event, fields) => emit("error", event, fields),
  };
}

export const silentLogger: Logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
