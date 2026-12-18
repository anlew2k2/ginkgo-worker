// Scoped actions (fixed skills): an action whose opening lines declare `Applies to: <scope>` binds only within that
// scope. Inlining every such skill made a step's prompt carry all of them whatever the stack (a React change got the
// 90 KB Go convention: do.implement prompts reached 258 KB), so the prompt names each one with its scope and file, and
// the agent reads the file when its work falls within the scope. Actions without a scope line are contracts and stay
// inlined.

/** How many non-empty opening lines may hold the scope line. */
const SCOPE_WINDOW = 5;
const SCOPE_LINE = /^Applies to:\s*(.+)$/;
const MAX_SCOPE = 300;

/** The scope an action declares in its opening lines, cut to its first sentence; null for a contract action. */
export function actionScope(content: string): string | null {
  const opening = content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .slice(0, SCOPE_WINDOW);
  for (const line of opening) {
    const match = SCOPE_LINE.exec(line);
    if (!match?.[1]) continue;
    const scope = match[1].trim();
    const sentenceEnd = scope.search(/\.(\s|$)/);
    const sentence = sentenceEnd === -1 ? scope : scope.slice(0, sentenceEnd + 1);
    return sentence.length > MAX_SCOPE ? `${sentence.slice(0, MAX_SCOPE - 1)}…` : sentence;
  }
  return null;
}
