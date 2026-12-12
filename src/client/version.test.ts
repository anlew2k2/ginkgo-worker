import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { compareApiVersion, CONTRACT_API_VERSION } from "./version.ts";

describe("API version", () => {
  it("matches the synced contract and carries the server commit stamp", async () => {
    const doc: unknown = parse(await readFile(new URL("../../contracts/server-openapi.yaml", import.meta.url), "utf8"));
    expect(doc).toMatchObject({ info: { version: CONTRACT_API_VERSION, "x-ginkgo-server-commit": expect.stringMatching(/^[0-9a-f]{40}$/) } });
  });

  it("accepts the same major, warns on another minor, refuses another major", () => {
    expect(compareApiVersion("2.0", "2.0")).toEqual({ ok: true, warning: null });
    expect(compareApiVersion("2.3", "2.0")).toMatchObject({ ok: true, warning: expect.stringContaining("minor") });
    expect(compareApiVersion("1.0", "2.0")).toMatchObject({ ok: false });
    expect(compareApiVersion("3.0", "2.0")).toMatchObject({ ok: false });
  });

  it("is API 2.0 (multi-repository runs, MR9)", () => {
    expect(CONTRACT_API_VERSION).toBe("2.0");
    expect(compareApiVersion("1.0")).toMatchObject({ ok: false });
  });
});
