import { describe, expect, it } from "vitest";
import { InvalidResult, parseResultMarkdown } from "./result.ts";

const block = (json: string) => "# Done\n\nWork summary.\n\n```json\n" + json + "\n```\n";

describe("parseResultMarkdown", () => {
  it("splits the Markdown from the trailing JSON decision", () => {
    const parsed = parseResultMarkdown(block('{"outcome":"DONE","nodes":[{"id":"api","content":"Build it","depends_on":["plan"]}]}'));
    expect(parsed.markdown).toBe("# Done\n\nWork summary.\n");
    expect(parsed.decision).toEqual({ outcome: "DONE", nodes: [{ id: "api", content: "Build it", depends_on: ["plan"], actions: [] }] });
  });

  it("accepts trailing whitespace after the block", () => {
    expect(parseResultMarkdown(block('{"outcome":"DONE","stage_result":"PASS"}') + "\n\n").decision).toEqual({ outcome: "DONE", stage_result: "PASS" });
  });

  it("decodes finish_run, treating false as absent", () => {
    expect(parseResultMarkdown(block('{"outcome":"DONE","stage_result":"NO_OP","finish_run":true}')).decision).toEqual({
      outcome: "DONE",
      stage_result: "NO_OP",
      finish_run: true,
    });
    expect(parseResultMarkdown(block('{"outcome":"DONE","stage_result":"PASS","finish_run":false}')).decision).toEqual({
      outcome: "DONE",
      stage_result: "PASS",
    });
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
    ["a finish_run that is not a boolean", block('{"outcome":"DONE","stage_result":"NO_OP","finish_run":"yes"}'), "result.finish_run"],
    ["the API 2.0 `workspaces` key", block('{"outcome":"DONE","stage_result":"PASS","workspaces":[]}'), "result.workspaces"],
    ["a node's `writes_code` (API 2.0)", block('{"outcome":"DONE","nodes":[{"id":"a","content":"x","writes_code":true}]}'), "result.nodes[0].writes_code"],
    ["a node's `repository` (API 2.0)", block('{"outcome":"DONE","nodes":[{"id":"a","content":"x","repository":"r"}]}'), "result.nodes[0].repository"],
  ])("rejects %s", (_name, text, message) => {
    expect(() => parseResultMarkdown(text)).toThrow(InvalidResult);
    expect(() => parseResultMarkdown(text)).toThrow(message);
  });
});
