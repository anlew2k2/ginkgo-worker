// Small filesystem helpers: atomic writes and tolerant reads.
import { constants } from "node:fs";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { errnoCode } from "./decode.ts";

/** Write `text` atomically (temp file in the same folder, then rename), creating parent folders. */
export async function writeAtomic(path: string, text: string | Uint8Array, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, text, { mode, flag: "wx" });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw new Error(`could not write ${path}`, { cause: error });
  }
}

/** File text, or null when it does not exist. */
export async function readIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  }
}

export type BoundedRead = { kind: "missing" } | { kind: "not-regular" } | { kind: "too-large"; bytes: number } | { kind: "ok"; text: string };

/**
 * Read a file an untrusted process wrote: never follows a symlink, never blocks on a FIFO or device (only a
 * regular file is read), and reads at most `maxBytes`.
 */
export async function readRegularFileBounded(path: string, maxBytes: number): Promise<BoundedRead> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT") return { kind: "missing" };
    if (code === "ELOOP" || code === "EMLINK" || code === "ENXIO") return { kind: "not-regular" };
    throw new Error(`cannot open ${path}`, { cause: error });
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { kind: "not-regular" };
    if (info.size > maxBytes) return { kind: "too-large", bytes: info.size };
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > maxBytes) return { kind: "too-large", bytes: length };
    }
    return { kind: "ok", text: buffer.subarray(0, length).toString("utf8") };
  } finally {
    await handle.close();
  }
}
