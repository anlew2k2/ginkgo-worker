import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { workflowHash } from "../../domain/workflow.ts";
import { loadWorkflow, WorkflowUnavailable } from "./cache.ts";

const FILES: Record<string, string> = {
  "README.md": "# W\n\nA workflow.\n",
  "index.yaml":
    "actions: [ask]\nstages:\n  - id: s\n    instruction: stages/s.md\n    steps:\n      - {id: plan, type: plan, instruction: steps/plan.md}\n      - {id: synthesis, type: synthesis, instruction: steps/syn.md}\n",
  "stages/s.md": "Stage.\n",
  "steps/plan.md": "Plan.\n",
  "steps/syn.md": "Synthesize.\n",
  "actions/ask.md": "Ask.\n",
};
const HASH = workflowHash(new Map(Object.entries(FILES).map(([p, c]) => [p, Buffer.from(c)])));

let dir: string;
let fetched: string[];
let files: Record<string, string>;
const site: typeof fetch = async (input) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  fetched.push(url);
  const path = url.replace("http://site/w/v1.0.0/", "");
  const body = files[decodeURIComponent(path)];
  return body === undefined ? new Response("missing", { status: 404 }) : new Response(body);
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ginkgo-wf-"));
  fetched = [];
  files = { ...FILES };
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const ref = (hash = HASH) => ({ slug: "w", version: "v1.0.0", hash });

describe("workflow cache (WF18)", () => {
  it("downloads index.yaml, README.md and every referenced file, verifies the hash and caches forever", async () => {
    const loaded = await loadWorkflow(ref(), "http://site", dir, site);
    expect(loaded.index.stages[0]?.steps.map((s) => s.id)).toEqual(["plan", "synthesis"]);
    expect(loaded.files.get("actions/ask.md")).toBe("Ask.\n");
    expect(fetched.length).toBe(6);
    fetched = [];
    await loadWorkflow(ref(), "http://site", dir, site);
    expect(fetched).toEqual([]);
    expect(await readFile(join(dir, "w", "v1.0.0", "steps", "plan.md"), "utf8")).toBe("Plan.\n");
  });

  it("does not cache a version whose hash differs from the run's", async () => {
    files["steps/plan.md"] = "Tampered.\n";
    const error = await loadWorkflow(ref(), "http://site", dir, site).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(WorkflowUnavailable);
    expect(String(error)).toContain("but the run pinned");
    expect(await readdir(dir)).toEqual([]);
  });

  it("downloads again when the cached copy was damaged", async () => {
    await loadWorkflow(ref(), "http://site", dir, site);
    await writeFile(join(dir, "w", "v1.0.0", "steps", "plan.md"), "broken\n");
    fetched = [];
    const loaded = await loadWorkflow(ref(), "http://site", dir, site);
    expect(loaded.files.get("steps/plan.md")).toBe("Plan.\n");
    expect(fetched.length).toBe(6);
  });

  it("fails when a referenced file is missing on the site", async () => {
    delete files["actions/ask.md"];
    await expect(loadWorkflow(ref(), "http://site", dir, site)).rejects.toThrow("404");
  });
});
