import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { compareApiVersion, CONTRACT_API_VERSION } from "./version.ts";

describe("API version", () => {
  it("matches the synced contract and carries the server commit stamp", async () => {
    const doc: unknown = parse(await readFile(new URL("../../../contracts/server-openapi.yaml", import.meta.url), "utf8"));
    expect(doc).toMatchObject({ info: { version: CONTRACT_API_VERSION, "x-ginkgo-server-commit": expect.stringMatching(/^[0-9a-f]{40}$/) } });
  });

  it("accepts the same major at least at its minor, warns on a newer minor, refuses an older minor or another major", () => {
    expect(compareApiVersion("3.0", "3.0")).toEqual({ ok: true, warning: null });
    expect(compareApiVersion("3.2", "3.0")).toMatchObject({ ok: true, warning: expect.stringContaining("minor") });
    expect(compareApiVersion("3.2", "3.3")).toMatchObject({ ok: false, reason: expect.stringContaining("older") });
    expect(compareApiVersion("2.0", "3.0")).toMatchObject({ ok: false });
    expect(compareApiVersion("4.0", "3.0")).toMatchObject({ ok: false });
  });

  it("is API 3.5 (the worker sends keep_hold on releases and reads resumed_from_run_id)", () => {
    expect(CONTRACT_API_VERSION).toBe("3.5");
    expect(compareApiVersion("2.0")).toMatchObject({ ok: false });
  });
});
