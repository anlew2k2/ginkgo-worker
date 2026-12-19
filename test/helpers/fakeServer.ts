// In-process HTTP server implementing the worker endpoints of the contract over a FakeEngine, plus the static
// workflow site at /workflows (the `workflows_url` of GET /meta).
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join, normalize } from "node:path";
import { ApiError } from "../../src/services/ginkgo-client/api.ts";
import type { Completion, ErrorCode, Meta, ReleaseRequest, RunStatusesRequest } from "../../src/services/ginkgo-client/decode.ts";
import type { FakeEngine } from "./fakeEngine.ts";

export const WORKFLOWS_DIR = join(import.meta.dirname, "../fixtures/workflows");

export interface RecordedRequest {
  method: string;
  path: string;
  authorization: string | undefined;
  workerVersion: string | undefined;
}

function send(res: ServerResponse, status: number, body?: unknown, type = "application/json"): void {
  res.writeHead(status, body === undefined ? {} : { "Content-Type": type });
  res.end(body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body));
}

function error(res: ServerResponse, status: number, code: ErrorCode, message: string): void {
  send(res, status, { error: { code, message } });
}

async function readText(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks).toString("utf8");
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const text = await readText(req);
  return text === "" ? undefined : JSON.parse(text);
}

// The fake trusts its own test code: bodies are read as the contract types the worker sends.
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- a deliberate unchecked cast helper for the fake.
function as<T>(value: unknown): T {
  return value as T;
}

export class FakeServer {
  readonly requests: RecordedRequest[] = [];
  /** Every `complete` request body as received, byte for byte. */
  readonly completeBodies: { attempt: string; raw: string }[] = [];
  /** R-4 tests: the first `complete` starts an outage of this many ms, in which every API call answers 503. */
  completeOutageMs = 0;
  /** B1 tests: every `complete` answers 503 while the rest of the server works. */
  completeAlwaysFails = false;
  private downUntil = 0;
  private server: Server | null = null;
  url = "";

  readonly engine: () => FakeEngine;
  readonly token: string;

  constructor(engine: () => FakeEngine, token: string) {
    this.engine = engine;
    this.token = token;
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((e: unknown) => {
        if (e instanceof ApiError) error(res, e.status, e.code === "UNKNOWN" ? "INTERNAL" : e.code, e.message);
        else error(res, 500, "INTERNAL", e instanceof Error ? e.message : String(e));
      });
    });
    await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", resolve));
    const address = this.server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${address.port}`;
    return this.url;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.url);
    const path = url.pathname;
    if (path.startsWith("/workflows/")) {
      const file = normalize(join(WORKFLOWS_DIR, decodeURIComponent(path.slice("/workflows/".length))));
      if (!file.startsWith(WORKFLOWS_DIR)) return send(res, 404);
      return readFile(file).then(
        (bytes) => send(res, 200, bytes.toString("utf8"), "text/plain"),
        () => send(res, 404),
      );
    }
    this.requests.push({
      method: req.method ?? "",
      path,
      authorization: req.headers.authorization,
      workerVersion: typeof req.headers["x-worker-version"] === "string" ? req.headers["x-worker-version"] : undefined,
    });
    if (Date.now() < this.downUntil) return error(res, 503, "INTERNAL", "the server is down");
    if (path === "/api/v1/meta") return send(res, 200, { api_version: "3.5", server_commit: "fake", workflows_url: `${this.url}/workflows` } satisfies Meta);
    if (req.headers.authorization !== `Bearer ${this.token}`) return error(res, 401, "UNAUTHORIZED", "bad token");
    const engine = this.engine();
    if (path === "/api/v1/claims" && req.method === "POST") {
      const claim = engine.claim();
      return claim ? send(res, 200, claim) : send(res, 204);
    }
    if (path === "/api/v1/run-statuses" && req.method === "POST")
      return send(res, 200, { runs: engine.runStatuses(as<RunStatusesRequest>(await readBody(req)).run_ids) });
    const match = /^\/api\/v1\/attempts\/([^/]+)\/([a-z-]+)$/.exec(path);
    if (!match?.[1] || !match[2]) return error(res, 404, "NOT_FOUND", path);
    const [, attemptId, action] = match;
    if (action === "inputs") {
      const content = engine.input(attemptId, url.searchParams.get("ref") ?? "");
      return content === null ? error(res, 404, "NOT_FOUND", "input") : send(res, 200, content, "text/markdown");
    }
    if (!engine.attempts.has(attemptId) && action !== "complete") return error(res, 409, "LEASE_LOST", "lease lost");
    const raw = await readText(req);
    const payload: unknown = raw === "" ? undefined : JSON.parse(raw);
    if (action === "complete") {
      this.completeBodies.push({ attempt: attemptId, raw });
      if (this.completeAlwaysFails) return error(res, 503, "INTERNAL", "this body always fails");
      if (this.completeOutageMs > 0 && this.downUntil === 0) {
        this.downUntil = Date.now() + this.completeOutageMs;
        return error(res, 503, "INTERNAL", "the server is down");
      }
    }
    if (action === "heartbeat")
      return send(res, 200, {
        lease_expires_at: new Date(Date.now() + 300_000).toISOString(),
        cancel_requested: engine.cancelRequested || engine.status !== "RUNNING",
      });
    if (action === "release") {
      return send(res, 200, engine.release(attemptId, as<ReleaseRequest>(payload).reason));
    }
    if (action === "complete") {
      const ack = engine.complete(attemptId, as<Completion>(payload));
      return ack === "LEASE_LOST" ? error(res, 409, "LEASE_LOST", "lease lost") : send(res, 200, ack);
    }
    return error(res, 404, "NOT_FOUND", path);
  }
}
