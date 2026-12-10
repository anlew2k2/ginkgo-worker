import { describe, expect, it } from "vitest";
import { InvalidResult, parseResultMarkdown } from "./result.ts";

const block = (json: string) => "# Done\n\nWork summary.\n\n```json\n" + json + "\n```\n";

describe("parseResultMarkdown", () => {
  it("splits the Markdown from the trailing JSON decision", () => {
    const parsed = parseResultMarkdown(block('{"outcome":"DONE","nodes":[{"id":"api","content":"Build it","depends_on":["plan"],"writes_code":true}]}'));
    expect(parsed.markdown).toBe("# Done\n\nWork summary.\n");
    expect(parsed.decision).toEqual({ outcome: "DONE", nodes: [{ id: "api", content: "Build it", depends_on: ["plan"], writes_code: true, actions: [] }] });
  });

  it("accepts trailing whitespace after the block and a workspace without base_commit", () => {
    const parsed = parseResultMarkdown(
      block('{"outcome":"DONE","stage_result":"PASS","workspace":{"repository":"/tmp/o.git","base_branch":"main","integration_branch":"feature/x"}}') + "\n\n",
    );
    expect(parsed.decision.workspace).toEqual({ repository: "/tmp/o.git", base_branch: "main", integration_branch: "feature/x" });
  });

  it("keeps earlier ```json evidence blocks in the Markdown and decodes only the last block", () => {
    const evidence = '# Done\n\nThe API answered:\n\n```json\n{"status":200}\n```\n\nAll good.\n\n';
    const parsed = parseResultMarkdown(evidence + '```json\n{"outcome":"DONE","nodes":[{"id":"a","content":"x\\n```json\\n{}\\n```"}]}\n```\n');
    expect(parsed.markdown).toBe(evidence.trimEnd() + "\n");
    expect(parsed.decision.nodes?.[0]?.content).toBe("x\n```json\n{}\n```");
  });

  it.each([
    ["no block", "# Only prose\n", "does not end with a fenced"],
    ["block not last", block('{"outcome":"DONE"}') + "more prose\n", "does not end with a fenced"],
    ["bad JSON", block("{outcome: DONE}"), "not valid JSON"],
    ["array", block("[1]"), "not a JSON object"],
    ["unknown outcome", block('{"outcome":"MAYBE"}'), "result.outcome"],
    ["unknown key", block('{"outcome":"DONE","extra":1}'), "result.extra"],
    ["bad node id", block('{"outcome":"DONE","nodes":[{"id":"Bad_Id","content":"x"}]}'), "result.nodes[0].id"],
    ["empty content", block('{"outcome":"DONE","nodes":[{"id":"a","content":""}]}'), "result.nodes[0].content"],
    [
      "bad base commit",
      block('{"outcome":"DONE","workspace":{"repository":"r","base_branch":"m","integration_branch":"f","base_commit":"abc"}}'),
      "workspace.base_commit",
    ],
  ])("rejects %s", (_name, text, message) => {
    expect(() => parseResultMarkdown(text)).toThrow(InvalidResult);
    expect(() => parseResultMarkdown(text)).toThrow(message);
  });
});
