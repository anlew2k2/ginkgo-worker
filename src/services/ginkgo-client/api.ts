// Typed HTTP client of ginkgo-server for the worker operations of its contract (tag `worker`). Every request carries
// `Authorization: Bearer <worker token>` (except GET /meta) and `X-WORKER-VERSION`. Responses are decoded at
// this boundary; failures become ApiError (contract error body) or TransportError (network, timeout, 5xx).
import { decodeAck, decodeClaim, decodeErrorBody, decodeHeartbeat, decodeMeta, decodeRunStatuses } from "./decode.ts";
import type { Claim, Completion, CompletionAck, ErrorCode, Heartbeat, Meta, ReleaseRequest, RunStatuses, WorkerMode } from "./types.ts";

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

/**
 * The attempt is no longer this worker's: its lease expired, or it was closed meanwhile (for example the user
 * released the run, NG4). Either way the worker stops and never completes it.
 */
export function isLeaseLost(error: unknown): boolean {
  return error instanceof ApiError && (error.code === "LEASE_LOST" || error.code === "ATTEMPT_CLOSED");
}

/** A heartbeat answered 409 for any reason: the attempt is not running for this worker any more. */
export function isHeartbeatRefused(error: unknown): boolean {
  return isLeaseLost(error) || (error instanceof ApiError && error.status === 409);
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

  /** One STEP attempt, or null on 204. */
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

  async complete(attemptId: string, body: Completion): Promise<CompletionAck> {
    return decodeAck(await this.json("POST", `/attempts/${encodeURIComponent(attemptId)}/complete`, body));
  }

  /** NG10: statuses of the given runs, as far as this worker had attempts in them. */
  async runStatuses(runIds: readonly string[]): Promise<RunStatuses> {
    return decodeRunStatuses(await this.json("POST", "/run-statuses", { run_ids: runIds }));
  }

  /** NG4: this worker cannot do the run; the attempt is cancelled without counting and the run returns to the pool. */
  async release(attemptId: string, body: ReleaseRequest): Promise<CompletionAck> {
    return decodeAck(await this.json("POST", `/attempts/${encodeURIComponent(attemptId)}/release`, body));
  }
}

/** Run ids per POST /run-statuses request (the contract allows 1 to 200). */
export const MAX_RUN_STATUS_IDS = 100;

/** Bytes of the JSON body `complete` would send (A4: at most 4 MiB). */
export function completionBytes(body: Completion): number {
  return Buffer.byteLength(JSON.stringify(body));
}

export const MAX_COMPLETION_BYTES = 4 * 1024 * 1024;
