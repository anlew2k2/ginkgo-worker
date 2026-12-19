import { describe, expect, it } from "vitest";
import { createLogger } from "./log.ts";
import { redactSecrets } from "./redact.ts";

describe("redactSecrets (R-20)", () => {
  it("redacts common token patterns and keeps their prefix", () => {
    const cases: [string, string][] = [
      ["remote: ghp_abcdefghijklmnopqrstuvwxyz0123456789 denied", "remote: ghp_[REDACTED] denied"],
      ["gho_abcdefghijklmnopqrstuvwxyz0123", "gho_[REDACTED]"],
      ["token github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz", "token github_pat_[REDACTED]"],
      ["OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwx", "OPENAI_API_KEY=sk-[REDACTED]"],
      ["x-api-key: sk-ant-api03-abcdefghijklmnop_qrs-tuv", "x-api-key: sk-ant-[REDACTED]"],
      ["worker token gk_w_abc123def456 rejected", "worker token gk_w_[REDACTED] rejected"],
      ["user gk_u_0123456789abcdef", "user gk_u_[REDACTED]"],
      ["slack xoxb-1234567890-abcdefghij and xoxp-12345678-abcdefgh", "slack xoxb-[REDACTED] and xoxp-[REDACTED]"],
      ["aws AKIAIOSFODNN7EXAMPLE key", "aws [REDACTED] key"],
      ["Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.e30.abc_def-ghi", "Authorization: Bearer [REDACTED]"],
    ];
    for (const [input, expected] of cases) expect(redactSecrets(input)).toBe(expected);
  });

  it("redacts a Bearer value only when it looks like a token (20+ characters with a digit)", () => {
    expect(redactSecrets("Authorization: Bearer abcdefghij0123456789")).toBe("Authorization: Bearer [REDACTED]");
    for (const text of ["missing Bearer token in the request", "Bearer authentication-required-here-ok", "Bearer abc123"])
      expect(redactSecrets(text)).toBe(text);
  });

  it("leaves ordinary text alone", () => {
    const text = "task-runner failed: exit 1 at risk-assessment-for-the-project; see https://github.com/o/r/pull/12";
    expect(redactSecrets(text)).toBe(text);
  });

  it("is applied to every log line, errors and nested fields included", () => {
    const lines: string[] = [];
    const log = createLogger("debug", (line) => lines.push(line));
    log.warn("provider.failed", { detail: "Bearer abcdefgh1234567890abcdefgh", error: new Error("bad", { cause: new Error("xoxb-1234567890-abcdefghij") }) });
    expect(lines.join("")).not.toMatch(/abcdefgh12345678|1234567890-abcdefghij/);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ detail: "Bearer [REDACTED]", error: { cause: { message: "xoxb-[REDACTED]" } } });
  });

  it("S5: redacts a token that follows a newline inside a logged value (the JSON escape would hide it)", () => {
    const lines: string[] = [];
    const log = createLogger("debug", (line) => lines.push(line));
    const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    log.warn("provider.failed", { detail: `exit 128\n${token}`, nested: { list: [`x\n${token}`] }, error: new Error(`push\n${token}`) });
    expect(lines.join("")).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ detail: "exit 128\nghp_[REDACTED]", nested: { list: ["x\nghp_[REDACTED]"] } });
  });
});
