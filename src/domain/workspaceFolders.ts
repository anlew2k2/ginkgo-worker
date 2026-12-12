// Sub-folder names of a read-only step's working directory (MR8, backlog/05a §8): one worktree per repository of
// the run, named after the repository, in `workspaces` order:
//   1. the part after the last `/` or `:` of `repository`, without trailing `/` and without a `.git` suffix;
//   2. every character outside [A-Za-z0-9._-] becomes `-`; an empty name or one starting with `.` becomes `repo`;
//   3. a name already used gets `-2`, `-3`, … until it is free.

function baseName(repository: string): string {
  const trimmed = repository.replace(/\/+$/, "");
  const last = trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf(":")) + 1).replace(/\.git$/, "");
  const safe = last.replace(/[^A-Za-z0-9._-]/g, "-");
  return safe === "" || safe.startsWith(".") ? "repo" : safe;
}

/** Folder names for `repositories`, in the same order. */
export function readFolderNames(repositories: readonly string[]): string[] {
  const used = new Set<string>();
  return repositories.map((repository) => {
    const base = baseName(repository);
    let name = base;
    for (let n = 2; used.has(name); n++) name = `${base}-${n}`;
    used.add(name);
    return name;
  });
}
