// A workflow version as the worker uses it (protocol.md §1): the decoded index.yaml, its file set, its action
// catalogue and the content hash. The worker does not re-check the workflow rules (ginkgo-workflows CI does);
// it decodes only what it needs and checks the hash against the claim.
import { createHash } from "node:crypto";
import { asArray, asOneOf, asRecord, asString, DecodeError } from "../lib/decode.ts";

export interface WorkflowStep {
  id: string;
  type: "plan" | "task" | "synthesis";
  instruction: string;
  depends_on: string[];
  actions: string[];
  /** API 3.2: `continue` (default) goes on in the run's agent session; `fresh` starts a session of its own. */
  session: "continue" | "fresh";
}

export interface WorkflowStage {
  id: string;
  instruction: string;
  steps: WorkflowStep[];
}

export interface WorkflowIndex {
  actions: string[];
  stages: WorkflowStage[];
}

const ID = /^[a-z][a-z0-9-]{0,47}$/;

/** A relative path inside the version folder: `/` separators, no `..`, not absolute. */
export function isSafeRelativePath(path: string): boolean {
  if (path === "" || path.startsWith("/") || path.includes("\\") || path.includes("\0")) return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function relPath(value: unknown, path: string): string {
  const p = asString(value, path, { min: 1 });
  if (!isSafeRelativePath(p)) throw new DecodeError(path, "must be a relative path inside the version folder");
  return p;
}

function ids(value: unknown, path: string): string[] {
  return value === undefined ? [] : asArray(value, path).map((v, i) => asString(v, `${path}[${i}]`, { pattern: ID }));
}

export function decodeWorkflowIndex(value: unknown): WorkflowIndex {
  const r = asRecord(value, "index");
  return {
    actions: ids(r.actions, "index.actions"),
    stages: asArray(r.stages, "index.stages").map((s, i) => {
      const stage = asRecord(s, `index.stages[${i}]`);
      const sp = `index.stages[${i}]`;
      return {
        id: asString(stage.id, `${sp}.id`, { pattern: ID }),
        instruction: relPath(stage.instruction, `${sp}.instruction`),
        steps: asArray(stage.steps, `${sp}.steps`).map((t, j) => {
          const step = asRecord(t, `${sp}.steps[${j}]`);
          const tp = `${sp}.steps[${j}]`;
          return {
            id: asString(step.id, `${tp}.id`, { pattern: ID }),
            type: asOneOf(step.type, `${tp}.type`, ["plan", "task", "synthesis"] as const),
            instruction: relPath(step.instruction, `${tp}.instruction`),
            depends_on: ids(step.depends_on, `${tp}.depends_on`),
            actions: ids(step.actions, `${tp}.actions`),
            session: step.session === undefined ? "continue" : asOneOf(step.session, `${tp}.session`, ["continue", "fresh"] as const),
          };
        }),
      };
    }),
  };
}

/** Union of top-level `actions` and every step's `actions`. */
export function actionCatalogue(index: WorkflowIndex): Set<string> {
  return new Set([...index.actions, ...index.stages.flatMap((s) => s.steps.flatMap((t) => t.actions))]);
}

/** README.md, index.yaml, every instruction and actions/<id>.md of the catalogue; unique, sorted by UTF-8 bytes. */
export function workflowFileSet(index: WorkflowIndex): string[] {
  const paths = new Set(["README.md", "index.yaml"]);
  for (const stage of index.stages) {
    paths.add(stage.instruction);
    for (const step of stage.steps) paths.add(step.instruction);
  }
  for (const action of actionCatalogue(index)) paths.add(`actions/${action}.md`);
  return sortByBytes([...paths]);
}

export function sortByBytes(paths: readonly string[]): string[] {
  return paths.toSorted((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
}

/** `sha256:<hex>` over `<path>\n<byte length>\n<content>\n` for each file sorted by path bytes. */
export function workflowHash(files: ReadonlyMap<string, Uint8Array>): string {
  const hash = createHash("sha256");
  for (const path of sortByBytes([...files.keys()])) {
    const content = files.get(path) ?? new Uint8Array();
    hash.update(`${path}\n${content.byteLength}\n`, "utf8");
    hash.update(content);
    hash.update("\n", "utf8");
  }
  return `sha256:${hash.digest("hex")}`;
}

export function findStage(index: WorkflowIndex, stageId: string): WorkflowStage | undefined {
  return index.stages.find((s) => s.id === stageId);
}
