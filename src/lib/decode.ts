// Decoding helpers for data crossing a boundary (HTTP bodies, YAML, JSON files, agent output).
// Each helper either returns a value of the asked type or throws DecodeError naming the path.

export class DecodeError extends Error {
  readonly path: string;

  constructor(path: string, problem: string, options?: { cause?: unknown }) {
    super(`${path} ${problem}`, options);
    this.name = "DecodeError";
    this.path = path;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw new DecodeError(path, "must be an object");
  return value;
}

export interface StringRules {
  min?: number;
  max?: number;
  pattern?: RegExp;
}

export function asString(value: unknown, path: string, rules: StringRules = {}): string {
  if (typeof value !== "string") throw new DecodeError(path, "must be a string");
  if (rules.min !== undefined && value.length < rules.min) throw new DecodeError(path, `must have at least ${rules.min} characters`);
  if (rules.max !== undefined && value.length > rules.max) throw new DecodeError(path, `must have at most ${rules.max} characters`);
  if (rules.pattern && !rules.pattern.test(value)) throw new DecodeError(path, `must match ${String(rules.pattern)}`);
  return value;
}

export function asNullableString(value: unknown, path: string, rules: StringRules = {}): string | null {
  return value === null ? null : asString(value, path, rules);
}

export function asOptionalString(value: unknown, path: string, rules: StringRules = {}): string | undefined {
  return value === undefined ? undefined : asString(value, path, rules);
}

export function asBool(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw new DecodeError(path, "must be a boolean");
  return value;
}

export function asInt(value: unknown, path: string, rules: { min?: number; max?: number } = {}): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new DecodeError(path, "must be an integer");
  if (rules.min !== undefined && value < rules.min) throw new DecodeError(path, `must be at least ${rules.min}`);
  if (rules.max !== undefined && value > rules.max) throw new DecodeError(path, `must be at most ${rules.max}`);
  return value;
}

export function asArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new DecodeError(path, "must be an array");
  return value;
}

export function asStringArray(value: unknown, path: string, rules: StringRules = {}): string[] {
  return asArray(value, path).map((item, i) => asString(item, `${path}[${i}]`, rules));
}

export function asOneOf<const T extends string>(value: unknown, path: string, options: readonly T[]): T {
  const found = options.find((option) => option === value);
  if (found === undefined) throw new DecodeError(path, `must be one of ${options.join(", ")}`);
  return found;
}

/** Reject keys outside `allowed` (closed objects such as settings.yaml and the agent result). */
export function onlyKeys(record: Record<string, unknown>, path: string, allowed: readonly string[]): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw new DecodeError(`${path}.${key}`, "is not a known key");
  }
}

/** The errno code of a Node system error, if any. */
export function errnoCode(error: unknown): string | undefined {
  if (error instanceof Error && "code" in error && typeof error.code === "string") return error.code;
  return undefined;
}

export const COMMIT_SHA = /^[0-9a-f]{40}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
