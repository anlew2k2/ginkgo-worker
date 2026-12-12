import { describe, expect, it } from "vitest";
import { InvalidResult, parseResultMarkdown } from "./result.ts";

const block = (json: string) => "# Done\n\nWork summary.\n\n```json\n" + json + "\n```\n";

describe("parseResultMarkdown", () => {
  it("splits the Markdown from the trailing JSON decision", () => {
    const parsed = parseResultMarkdown(block('{"outcome":"DONE","nodes":[{"id":"api","content":"Build it","depends_on":["plan"],"writes_code":true}]}'));
    expect(parsed.markdown).toBe("# Done\n\nWork summary.\n");
    expect(parsed.decision).toEqual({ outcome: "DONE", nodes: [{ id: "api", content: "Build it", depends_on: ["plan"], writes_code: true, actions: [] }] });
  });

  it("accepts trailing whitespace after the block and workspaces without base_commit", () => {
    const parsed = parseResultMarkdown(
      block('{"outcome":"DONE","stage_result":"PASS","workspaces":[{"repository":"/tmp/o.git","base_branch":"main","integration_branch":"feature/x"}]}') +
        "\n\n",
    );
    expect(parsed.decision.workspaces).toEqual([{ repository: "/tmp/o.git", base_branch: "main", integration_branch: "feature/x" }]);
  });

  it("decodes several repositories in order and a node's repository (MR2, MR4)", () => {
    const parsed = parseResultMarkdown(
      block(
        JSON.stringify({
          outcome: "DONE",
          nodes: [{ id: "web", content: "x", writes_code: true, repository: "git@h:acme/web.git" }],
          workspaces: [
            { repository: "git@h:acme/api.git", base_branch: "main", integration_branch: "feature/x", base_commit: "a".repeat(40) },
            { repository: "git@h:acme/web.git", base_branch: "develop", integration_branch: "feature/x" },
          ],
        }),
      ),
    );
    expect(parsed.decision.workspaces?.map((w) => w.repository)).toEqual(["git@h:acme/api.git", "git@h:acme/web.git"]);
    expect(parsed.decision.workspaces?.[0]?.base_commit).toBe("a".repeat(40));
    expect(parsed.decision.nodes?.[0]).toEqual({ id: "web", content: "x", depends_on: [], writes_code: true, repository: "git@h:acme/web.git", actions: [] });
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
      block('{"outcome":"DONE","workspaces":[{"repository":"r","base_branch":"m","integration_branch":"f","base_commit":"abc"}]}'),
      "workspaces[0].base_commit",
    ],
    ["the 1.0 `workspace` key", block('{"outcome":"DONE","workspace":{"repository":"r","base_branch":"m","integration_branch":"f"}}'), "return `workspaces`"],
    ["an empty workspaces list", block('{"outcome":"DONE","workspaces":[]}'), "1 to 20 repositories"],
    [
      "more than 20 repositories",
      block(
        JSON.stringify({
          outcome: "DONE",
          workspaces: Array.from({ length: 21 }, (_, i) => ({ repository: `r${i}`, base_branch: "m", integration_branch: "f" })),
        }),
      ),
      "1 to 20 repositories",
    ],
    [
      "an unknown workspace key",
      block('{"outcome":"DONE","workspaces":[{"repository":"r","base_branch":"m","integration_branch":"f","x":1}]}'),
      "workspaces[0].x",
    ],
    ["an empty node repository", block('{"outcome":"DONE","nodes":[{"id":"a","content":"x","writes_code":true,"repository":""}]}'), "nodes[0].repository"],
  ])("rejects %s", (_name, text, message) => {
    expect(() => parseResultMarkdown(text)).toThrow(InvalidResult);
    expect(() => parseResultMarkdown(text)).toThrow(message);
  });
});
