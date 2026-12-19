import { describe, expect, it } from "vitest";
import { looksLikeRunFile, parseArtifactRefs } from "./artifacts.ts";

const H1 = "a".repeat(64);
const H2 = "0123456789abcdef".repeat(4);

describe("parseArtifactRefs (R-5)", () => {
  it("reads only the prescribed form: a backticked relative path immediately followed by sha256:<hex>", () => {
    const text = [
      "# Done",
      `- \`docs/spec.md\` sha256:${H1}`,
      `- \`reports/review.md\` \`sha256:${H2.toUpperCase()}\``,
      `| \`out/data.csv\` | ${H2} |`,
      "- `notes.md` without a checksum",
      `- sha256:${H1} without a path`,
    ].join("\n");
    expect(parseArtifactRefs(text)).toEqual([
      { path: "docs/spec.md", sha256: H1 },
      { path: "reports/review.md", sha256: H2 },
    ]);
  });

  it("S3: ignores prose that mentions a checksum, image references, URLs, home and escaping paths", () => {
    const text = [
      `Pushed \`ghcr.io/acme/app:1.4\` sha256:${H1}`,
      `Verified \`go1.23.tar.gz\` (\`sha256:${H1}\`)`,
      `Downloaded \`go1.23.tar.gz\` ${H1}`,
      `- \`https://example.com/a.md\` sha256:${H1}`,
      `- \`~/a.md\` sha256:${H1}`,
      `- \`/etc/hosts\` sha256:${H1}`,
      `- \`../elsewhere.md\` sha256:${H1}`,
      `- \`a.md\` sha256:${H1}${H1}`,
    ].join("\n");
    expect(parseArtifactRefs(text)).toEqual([]);
    expect(["a.md", "dir/b.txt", "x/../y"].map(looksLikeRunFile)).toEqual([true, true, false]);
  });
});
