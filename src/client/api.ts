// Typed HTTP client for the worker operations of the server contract (tag `worker`). Every request carries
// `Authorization: Bearer <worker token>` (except GET /meta) and `X-WORKER-VERSION`. Responses are decoded at
// this boundary; failures become ApiError (contract error body) or TransportError (network, timeout, 5xx).
import {
  decodeAck,
  decodeClaim,
  decodeConflict,
  decodeErrorBody,
  decodeHeartbeat,
  decodeIntent,
  decodeMergeState,
  decodeMeta,
  type Claim,
  type Completion,
  type CompletionAck,
  type ConflictResult,
  type Heartbeat,
  type Intent,
  type MergeState,
  type Meta,
  type WorkerMode,
  type Workspace,
} from "./decode.ts";
import type { components } from "./generated/openapi.ts";

type ErrorCode = components["schemas"]["ErrorBody"]["code"];

/** The server answered with a contract error (4xx with an `Error` body). */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode | "UNKNOWN";

  constructor(status: number, code: ErrorCode | "UNKNOWN", message: string) {
    super(`HTTP ${status} ${code}: ${message}`);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/** The request may not have reached the server, or the server failed (network error, timeout, 5xx). Retryable. */
export class TransportError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TransportError";
  }
}

export function isLeaseLost(error: unknown): boolean {
  return error instanceof ApiError && error.code === "LEASE_LOST";
}

export interface ApiOptions {
  baseUrl: string;
  token: string;
  workerVersion: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

type Method = "GET" | "POST";

export class WorkerApi {
  readonly baseUrl: string;
  private readonly token: string;
  private readonly workerVersion: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ApiOptions) {
    this.baseUrl = `${options.baseUrl.replace(/\/+$/, "")}/api/v1`;
    this.token = options.token;
    this.workerVersion = options.workerVersion;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.fetchImpl = options.fetch ?? fetch;
  }

  private async request(method: Method, path: string, body: unknown, auth = true): Promise<Response> {
    const headers: Record<string, string> = { "X-WORKER-VERSION": this.workerVersion, Accept: "application/json, text/markdown" };
    if (auth) headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new TransportError(`${method} ${path} did not complete`, { cause: error });
    }
    if (response.ok) return response;
    const text = await response.text().catch(() => "");
    if (response.status >= 500) throw new TransportError(`${method} ${path} returned ${response.status}`);
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    const error = decodeErrorBody(parsed);
    throw new ApiError(response.status, error?.code ?? "UNKNOWN", error?.message ?? text.slice(0, 300));
  }

  private async json(method: Method, path: string, body?: unknown, auth = true): Promise<unknown> {
    const response = await this.request(method, path, body, auth);
    try {
      return await response.json();
    } catch (error) {
      throw new TransportError(`${method} ${path} returned a body that is not JSON`, { cause: error });
    }
  }

  async meta(): Promise<Meta> {
    return decodeMeta(await this.json("GET", "/meta", undefined, false));
  }

  /** One unit of work, or null on 204. */
  async claim(mode: WorkerMode): Promise<Claim | null> {
    const response = await this.request("POST", "/claims", { mode });
    if (response.status === 204) return null;
    return decodeClaim(await response.json());
  }

  async input(attemptId: string, ref: string): Promise<string> {
    const response = await this.request("GET", `/attempts/${encodeURIComponent(attemptId)}/inputs?ref=${encodeURIComponent(ref)}`, undefined);
    return response.text();
  }

  async heartbeat(attemptId: string): Promise<Heartbeat> {
    return decodeHeartbeat(await this.json("POST", `/attempts/${encodeURIComponent(attemptId)}/heartbeat`));
  }

  /** G1, MR3: the whole set of repositories with resolved base commits, in the order the agent declared them. */
  async intent(attemptId: string, workspaces: readonly Workspace[]): Promise<Intent> {
    return decodeIntent(await this.json("POST", `/attempts/${encodeURIComponent(attemptId)}/intents`, { workspaces }));
  }

  async pendingMerge(attemptId: string, body: { step_id: string; head: string; base: string }): Promise<MergeState> {
    return decodeMergeState(await this.json("POST", `/attempts/${encodeURIComponent(attemptId)}/pending-merge`, body));
  }

  async merged(attemptId: string, body: { step_id: string; head: string }): Promise<MergeState> {
    return decodeMergeState(await this.json("POST", `/attempts/${encodeURIComponent(attemptId)}/merged`, body));
  }

  async adopt(attemptId: string, body: { step_id: string; head: string }): Promise<MergeState> {
    return decodeMergeState(await this.json("POST", `/attempts/${encodeURIComponent(attemptId)}/adopt`, body));
  }

  async conflict(attemptId: string, body: { step_id: string }): Promise<ConflictResult> {
    return decodeConflict(await this.json("POST", `/attempts/${encodeURIComponent(attemptId)}/conflict`, body));
  }

  async complete(attemptId: string, body: Completion): Promise<CompletionAck> {
    return decodeAck(await this.json("POST", `/attempts/${encodeURIComponent(attemptId)}/complete`, body));
  }
}

/** Bytes of the JSON body `complete` would send (A4: at most 4 MiB). */
export function completionBytes(body: Completion): number {
  return Buffer.byteLength(JSON.stringify(body));
}

export const MAX_COMPLETION_BYTES = 4 * 1024 * 1024;
