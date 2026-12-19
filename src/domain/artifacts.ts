// Artifact references in a result (NG14, R-5): the output rule asks the agent to list each file it produced on a line
// of its own, its path relative to the run folder in backticks immediately followed by `sha256:<64 hex>`. Only that
// form is a reference: prose that merely mentions a checksum ("Pushed `ghcr.io/acme/app:1.4` sha256:…", "Verified
// `go1.23.tar.gz` (`sha256:…`)") or gives a bare hex digest is not, and neither is a path that does not look like a
// file under the run folder (absolute, home-relative, a URL or image reference with `:`, or leaving it with `..`).
// services/artifacts.ts checks the references against the run folder.

export interface ArtifactRef {
  /** The path as written, relative to the run folder. */
  path: string;
  /** Lower-case hex SHA-256. */
  sha256: string;
}

/** A backticked path, then spaces, then the checksum (itself optionally backticked). */
const REFERENCE = /`([^`\n]+)`[ \t]+`?sha256:([0-9a-fA-F]{64})(?![0-9a-fA-F])/g;

/** A relative path inside the run folder: no leading `/` or `~`, no `:` (URLs, images, drives), no `..`, no backslash. */
export function looksLikeRunFile(path: string): boolean {
  if (path === "" || path !== path.trim() || /^[/~]/.test(path) || /[:\\\0]/.test(path)) return false;
  return path.split("/").every((segment) => segment !== "..");
}

/** The file references in `markdown`, in the prescribed form only. */
export function parseArtifactRefs(markdown: string): ArtifactRef[] {
  const refs: ArtifactRef[] = [];
  for (const match of markdown.matchAll(REFERENCE)) {
    const path = match[1] ?? "";
    const hash = match[2] ?? "";
    if (looksLikeRunFile(path)) refs.push({ path, sha256: hash.toLowerCase() });
  }
  return refs;
}

/** The key of a reference, to tell the ones a result only copied from its inputs. */
export function refKey(ref: ArtifactRef): string {
  return `${ref.path}\n${ref.sha256}`;
}
