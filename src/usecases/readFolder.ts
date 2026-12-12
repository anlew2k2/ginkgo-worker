// The working directory of a read-only step in a run with workspaces (MR8, H10): a folder of the attempt under
// data/worktrees/ holding one detached worktree per repository at its integration head, in a sub-folder named
// after the repository (domain/workspaceFolders.ts). A single-repository run uses the same layout. The folder
// sits under data/worktrees/ so startup removes it after a crash like any other engine worktree.
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { RunWorkspace } from "../client/decode.ts";
import { readFolderNames } from "../domain/workspaceFolders.ts";
import type { RetryPolicy } from "../lib/retry.ts";
import { removeWorktree } from "../services/git/repo.ts";
import type { RepoLocation } from "./gitAccess.ts";
import { prepareReadWorktree, type PreparedWorktree } from "./stepBranch.ts";

export interface ReadFolderEntry {
  repository: string;
  /** Absolute path of the repository's read-only worktree inside the folder. */
  path: string;
  integrationHead: string;
}

export interface ReadFolder {
  root: string;
  entries: ReadFolderEntry[];
  worktrees: PreparedWorktree[];
}

/** Remove the worktrees of a read-only folder, then the folder itself. */
export async function removeReadFolder(folder: Pick<ReadFolder, "root" | "worktrees">): Promise<void> {
  for (const worktree of folder.worktrees) await removeWorktree(worktree.checkout, worktree.path);
  await rm(folder.root, { recursive: true, force: true });
}

/** Create the folder with one worktree per repository; on failure, nothing of it is left behind. */
export async function prepareReadFolder(workspaces: readonly RunWorkspace[], root: string, location: RepoLocation, retry: RetryPolicy): Promise<ReadFolder> {
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true, mode: 0o700 });
  const names = readFolderNames(workspaces.map((ws) => ws.repository));
  const folder: ReadFolder = { root, entries: [], worktrees: [] };
  try {
    for (const [i, workspace] of workspaces.entries()) {
      const path = join(root, names[i] ?? `repo-${i + 1}`);
      folder.worktrees.push(await prepareReadWorktree(workspace, path, location, retry));
      folder.entries.push({ repository: workspace.repository, path, integrationHead: workspace.integration_head });
    }
  } catch (error) {
    await removeReadFolder(folder).catch(() => undefined);
    throw error;
  }
  return folder;
}
