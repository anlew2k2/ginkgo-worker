// Workflow files of a version (WF18): downloaded from `<workflows_url>/<slug>/<version>/`, checked against the
// run's `workflow_hash`, and cached forever under data/workflows/<slug>/<version>/ (versions are immutable).
// A mismatch is never cached; the caller reports FAILED/HARNESS, or releases the run when the site is unreachable.
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { parse } from "yaml";
import { decodeWorkflowIndex, workflowFileSet, workflowHash, type WorkflowIndex } from "../../domain/workflow.ts";
import { errnoCode } from "../../lib/decode.ts";

export interface WorkflowRef {
  slug: string;
  version: string;
  hash: string;
}

export interface LoadedWorkflow {
  ref: WorkflowRef;
  index: WorkflowIndex;
  /** File text by path relative to the version folder. */
  files: ReadonlyMap<string, string>;
}

export class WorkflowUnavailable extends Error {
  /** The workflows site could not be reached from this machine (network error or timeout), unlike bad content. */
  readonly unreachable: boolean;

  constructor(message: string, options?: { cause?: unknown; unreachable?: boolean }) {
    super(message, options);
    this.name = "WorkflowUnavailable";
    this.unreachable = options?.unreachable ?? false;
  }
}

const MAX_FILE_BYTES = 1024 * 1024;
const MARKER = ".ginkgo-hash";
const SLUG = /^[a-z][a-z0-9-]{0,31}$/;
const VERSION = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

function decodeIndexText(text: string): WorkflowIndex {
  try {
    return decodeWorkflowIndex(parse(text));
  } catch (error) {
    throw new WorkflowUnavailable("index.yaml of the workflow version does not decode", { cause: error });
  }
}

function build(ref: WorkflowRef, raw: ReadonlyMap<string, Uint8Array>): LoadedWorkflow {
  const indexBytes = raw.get("index.yaml");
  if (!indexBytes) throw new WorkflowUnavailable("index.yaml is missing");
  const index = decodeIndexText(Buffer.from(indexBytes).toString("utf8"));
  const files = new Map([...raw].map(([path, bytes]) => [path, Buffer.from(bytes).toString("utf8")]));
  return { ref, index, files };
}

async function readCached(dir: string, ref: WorkflowRef): Promise<LoadedWorkflow | null> {
  let marker: string;
  try {
    marker = (await readFile(join(dir, MARKER), "utf8")).trim();
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    throw new Error(`cannot read workflow cache ${dir}`, { cause: error });
  }
  if (marker !== ref.hash) return null;
  // A damaged cache (missing or undecodable files, other content, or a folder replaced meanwhile) is ignored and
  // downloaded again.
  const raw = new Map<string, Uint8Array>();
  try {
    const indexText = await readFile(join(dir, "index.yaml"));
    const paths = workflowFileSet(decodeIndexText(indexText.toString("utf8")));
    for (const path of paths) raw.set(path, await readFile(join(dir, path)));
  } catch {
    return null;
  }
  if (workflowHash(raw) !== ref.hash) return null;
  return build(ref, raw);
}

async function download(fetchImpl: typeof fetch, url: string): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    throw new WorkflowUnavailable(`GET ${url} failed`, { cause: error, unreachable: true });
  }
  if (!response.ok) throw new WorkflowUnavailable(`GET ${url} returned ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MAX_FILE_BYTES) throw new WorkflowUnavailable(`${url} exceeds 1 MiB`);
  return bytes;
}

async function store(dir: string, ref: WorkflowRef, raw: ReadonlyMap<string, Uint8Array>): Promise<void> {
  const temp = `${dir}.${randomUUID()}.tmp`;
  try {
    for (const [path, bytes] of raw) {
      await mkdir(dirname(join(temp, path)), { recursive: true });
      await writeFile(join(temp, path), bytes);
    }
    await writeFile(join(temp, MARKER), `${ref.hash}\n`);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dirname(dir), { recursive: true });
    await rename(temp, dir);
  } catch (error) {
    await rm(temp, { recursive: true, force: true });
    throw new Error(`cannot cache workflow ${ref.slug}/${ref.version}`, { cause: error });
  }
}

/** The verified files of a workflow version, from the cache or downloaded. */
export async function loadWorkflow(ref: WorkflowRef, workflowsUrl: string, cacheRoot: string, fetchImpl: typeof fetch = fetch): Promise<LoadedWorkflow> {
  if (!SLUG.test(ref.slug) || !VERSION.test(ref.version)) throw new WorkflowUnavailable(`invalid workflow reference ${ref.slug}/${ref.version}`);
  const dir = join(cacheRoot, ref.slug, ref.version);
  const cached = await readCached(dir, ref);
  if (cached) return cached;
  const base = `${workflowsUrl.replace(/\/+$/, "")}/${ref.slug}/${ref.version}`;
  const indexBytes = await download(fetchImpl, `${base}/index.yaml`);
  const paths = workflowFileSet(decodeIndexText(Buffer.from(indexBytes).toString("utf8")));
  const raw = new Map<string, Uint8Array>([["index.yaml", indexBytes]]);
  for (const path of paths) if (path !== "index.yaml") raw.set(path, await download(fetchImpl, `${base}/${path.split("/").map(encodeURIComponent).join("/")}`));
  const actual = workflowHash(raw);
  if (actual !== ref.hash) throw new WorkflowUnavailable(`workflow ${ref.slug}/${ref.version} hashes to ${actual}, but the run pinned ${ref.hash}`);
  const loaded = build(ref, raw);
  // The files are verified in memory; a failed write (for example a concurrent attempt caching the same version)
  // only means the next attempt downloads them again.
  await store(dir, ref, raw).catch(() => undefined);
  return loaded;
}
