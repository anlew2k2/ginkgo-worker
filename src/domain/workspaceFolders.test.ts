import { describe, expect, it } from "vitest";
import { readFolderNames } from "./workspaceFolders.ts";

describe("read-only folder names (MR8)", () => {
  it("names each folder after the repository and numbers collisions in workspaces order", () => {
    expect(readFolderNames(["git@github.com:acme/api.git", "https://gitlab.example/x/api", "https://h/acme/web.git/"])).toEqual(["api", "api-2", "web"]);
  });

  it.each([
    ["git@github.com:api.git", "api"],
    ["/srv/git/My Repo.git", "My-Repo"],
    ["myrepo", "myrepo"],
    ["https://h/acme/.hidden", "repo"],
    ["https://h/acme/.git", "repo"],
    ["https://h/", "h"],
    ["ssh://h:2222/acme/ünïcode.git", "-n-code"],
  ])("maps %s to %s", (repository, name) => {
    expect(readFolderNames([repository])).toEqual([name]);
  });

  it("keeps numbering past names that are already taken", () => {
    expect(readFolderNames(["a/api", "b/api-2", "c/api", "d/api"])).toEqual(["api", "api-2", "api-3", "api-4"]);
  });
});
