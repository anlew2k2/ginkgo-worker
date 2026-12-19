import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { silentLogger } from "../lib/log.ts";
import { isCompletion, listOutbox, removeOutbox, writeOutbox } from "./outbox.ts";

const ID = "0193f000-0000-7000-8000-0000000000aa";
let dir: string;
beforeEach(async () => {
  dir = join(await mkdtemp(join(tmpdir(), "ginkgo-outbox-")), "outbox");
});
afterEach(() => rm(join(dir, ".."), { recursive: true, force: true }));

describe("outbox (R-4)", () => {
  it("writes an entry with mode 0600 and lists it back with the body unchanged", async () => {
    const body = { outcome: "FAILED" as const, failure: { cause: "PROVIDER" as const, detail: "x" }, workflow_version: "v1", result_md: "" };
    await writeOutbox(dir, { kind: "complete", attempt_id: ID, body });
    expect((await stat(join(dir, `${ID}.json`))).mode & 0o777).toBe(0o600);
    const [entry] = await listOutbox(dir, silentLogger);
    expect(entry).toMatchObject({ kind: "complete", attempt_id: ID, body });
    expect(JSON.stringify(entry?.kind === "complete" ? entry.body : null)).toBe(JSON.stringify(body));
    expect(JSON.parse(await readFile(join(dir, `${ID}.json`), "utf8"))).toMatchObject({ body });
    await removeOutbox(dir, ID);
    expect(await listOutbox(dir, silentLogger)).toEqual([]);
  });

  it("removes entries it cannot decode or that sit under another attempt's name", async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${ID}.json`), "{not json");
    const other = "0193f000-0000-7000-8000-0000000000bb";
    await writeFile(
      join(dir, `${other}.json`),
      JSON.stringify({ kind: "release", attempt_id: ID, run_id: "r", workflow_version: "v1", reason: "x", written_at: "t" }),
    );
    expect(await listOutbox(dir, silentLogger)).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("accepts only completion bodies the contract allows", () => {
    const base = { outcome: "DONE", workflow_version: "v1", result_md: "" };
    expect(isCompletion(base)).toBe(true);
    expect(isCompletion({ ...base, nodes: [{ id: "a", content: "c", depends_on: [], actions: [] }], stage_result: "PASS", finish_run: true })).toBe(true);
    expect(isCompletion({ ...base, outcome: "MAYBE" })).toBe(false);
    expect(isCompletion({ ...base, extra: 1 })).toBe(false);
    expect(isCompletion({ ...base, failure: { cause: "OOPS", detail: "" } })).toBe(false);
    expect(isCompletion({ ...base, usage: { provider: "c", model: null, input_tokens: "1" } })).toBe(false);
  });
});

describe("outbox release entries with keep_hold (API 3.5, R-6)", () => {
  it("keeps keep_hold so a replay sends the same body", async () => {
    await writeOutbox(dir, { kind: "release", attempt_id: ID, run_id: "r", workflow_version: "v1", reason: "shutting down", keep_hold: true });
    const [entry] = await listOutbox(dir, silentLogger);
    expect(entry).toMatchObject({ kind: "release", keep_hold: true, reason: "shutting down" });
  });

  it("drops an entry whose keep_hold is not true", async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, `${ID}.json`),
      JSON.stringify({ kind: "release", attempt_id: ID, run_id: "r", workflow_version: "v1", reason: "x", keep_hold: "yes", written_at: "t" }),
    );
    expect(await listOutbox(dir, silentLogger)).toEqual([]);
  });

  it("removes temp files a crash left from an interrupted write, at start", async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${ID}.json.123.abc.tmp`), "{half");
    expect(await listOutbox(dir, silentLogger)).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
  });
});
