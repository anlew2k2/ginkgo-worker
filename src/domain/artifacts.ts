// Artifact references in a result (NG14, R-5): the output rule asks the agent to list each file it produced on a line
// of its own, its path relative to the run folder in backticks and its checksum as `sha256:<64 hex>`. This module
// finds those references; services/artifacts.ts checks them against the run folder. Older results that give a bare
// 64-hex checksum on the line are read too. A line without a backticked path, or whose path is a URL or names a home
// folder, is not a reference.

export interface ArtifactRef {
  /** The path as written, relative to the run folder or absolute. */
  path: string;
  /** Lower-case hex SHA-256. */
  sha256: string;
}

const PREFIXED = /\bsha256:([0-9a-fA-F]{64})(?![0-9a-fA-F])/;
const BARE = /(?<![0-9a-fA-F])([0-9a-fA-F]{64})(?![0-9a-fA-F])/;
const BACKTICKED = /`([^`\n]+)`/g;
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//i;
const HASH_ONLY = /^(?:sha256:)?[0-9a-fA-F]{64}$/;

function pathOf(line: string): string | null {
  for (const match of line.matchAll(BACKTICKED)) {
    const candidate = (match[1] ?? "").trim();
    if (candidate === "" || HASH_ONLY.test(candidate) || candidate.includes("sha256:")) continue;
    if (URL_LIKE.test(candidate) || candidate.startsWith("~") || candidate.includes("\0")) return null;
    return candidate;
  }
  return null;
}

/** The file references in `markdown`: one per line at most, the first backticked path with the line's checksum. */
export function parseArtifactRefs(markdown: string): ArtifactRef[] {
  const refs: ArtifactRef[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const hash = (PREFIXED.exec(line) ?? BARE.exec(line))?.[1];
    if (hash === undefined) continue;
    const path = pathOf(line);
    if (path !== null) refs.push({ path, sha256: hash.toLowerCase() });
  }
  return refs;
}
