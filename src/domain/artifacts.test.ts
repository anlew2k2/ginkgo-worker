import { describe, expect, it } from "vitest";
import { parseArtifactRefs } from "./artifacts.ts";

const H1 = "a".repeat(64);
const H2 = "0123456789abcdef".repeat(4);

describe("parseArtifactRefs (R-5)", () => {
  it("reads a backticked path with sha256:<hex> on its line, and a bare 64-hex checksum of older results", () => {
    const text = [
      "# Done",
      `- \`docs/spec.md\` sha256:${H1}`,
      `- \`reports/review.md\` — \`sha256:${H2.toUpperCase()}\``,
      `| \`out/data.csv\` | ${H2} |`,
      "- `notes.md` without a checksum",
      `- sha256:${H1} without a path`,
    ].join("\n");
    expect(parseArtifactRefs(text)).toEqual([
      { path: "docs/spec.md", sha256: H1 },
      { path: "reports/review.md", sha256: H2 },
      { path: "out/data.csv", sha256: H2 },
    ]);
  });

  it("ignores URLs, home paths and longer hex strings", () => {
    const text = [`- \`https://example.com/a.md\` sha256:${H1}`, `- \`~/a.md\` sha256:${H1}`, `- \`a.md\` ${H1}${H1}`].join("\n");
    expect(parseArtifactRefs(text)).toEqual([]);
  });
});
