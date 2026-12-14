import { describe, expect, it } from "vitest";
import { hitlLeakSignals } from "./hitlLeak.ts";

const paths = {
  runFolder: "/home/u/.ginkgo/data/runs/4e8fef41-a76c-46b7-9bd8-c9aac9fecaa5",
  attemptDir: "/home/u/.ginkgo/data/attempts/6efd3435-0b1c-4d2e-9f00-1234567890ab",
};

const CLEAN = `## Questions

1. Should an empty page return 200 with an empty list, or 400?
   - A: 200 with an empty list (recommended: matches the other list endpoints)
   - B: 400 \`invalid_request\`

2. Which evidence of ownership should the import require? A: the admin role (recommended); B: a signed token.
`;

describe("hitlLeakSignals", () => {
  it("finds nothing in a clean question, even one that uses the word evidence", () => {
    expect(hitlLeakSignals(CLEAN, paths)).toEqual([]);
  });

  it("flags the literal run folder and attempt directory", () => {
    expect(hitlLeakSignals(`See ${paths.runFolder}/assess-report.md`, paths)).toEqual(["run_folder"]);
    expect(hitlLeakSignals(`Log: ${paths.attemptDir}/provider.log`, paths)).toEqual(["attempt_dir"]);
  });

  it("flags run and attempt paths of another worker home", () => {
    const text = "Report at /other/data/runs/7b526f43-1aa8-4bd0-a6a5-bd7714ab0bb3/x.md, log at /x/attempts/f808efef-f9a3-4993-9de4-f1c8267be055";
    expect(hitlLeakSignals(text, paths)).toEqual(["run_folder", "attempt_dir"]);
  });

  it("flags checksums by name or by digest", () => {
    expect(hitlLeakSignals("assess-report.md (SHA-256 recorded)", paths)).toEqual(["sha256"]);
    expect(hitlLeakSignals(`report.md ${"ab".repeat(32)}`, paths)).toEqual(["sha256"]);
  });

  it("flags the internal headings", () => {
    expect(hitlLeakSignals("## What I did\n\nRead the code.\n\n## Questions\n1. A or B?", paths)).toEqual(["what_i_did"]);
    expect(hitlLeakSignals("### What was done\n- x", paths)).toEqual(["what_i_did"]);
    expect(hitlLeakSignals("## Evidence\n- go test ./... ok", paths)).toEqual(["evidence_heading"]);
  });

  it("reports every signal of a fully leaked question once", () => {
    const leaked = `## What I did\n\n## Evidence\n\n- ${paths.runFolder}/r.md sha256 ${"0".repeat(64)}\n\n## Questions\n1. A or B?`;
    expect(hitlLeakSignals(leaked, paths)).toEqual(["run_folder", "sha256", "what_i_did", "evidence_heading"]);
  });
});
