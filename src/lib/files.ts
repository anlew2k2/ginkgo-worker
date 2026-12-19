// Small filesystem helpers: atomic writes and tolerant reads.
import { constants } from "node:fs";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { errnoCode } from "./decode.ts";

/** Suffix of the temporary files writeAtomic renames into place; one left behind is an interrupted write. */
export const TEMP_SUFFIX = ".tmp";

/**
 * Write `text` atomically (temp file in the same folder, then rename), creating parent folders. With `durable`, the
 * temp file is flushed to disk before the rename and the folder after it, so a crash right after the call returns
 * cannot leave an empty or missing file (the outbox relies on that).
 */
export async function writeAtomic(path: string, text: string | Uint8Array, mode = 0o600, options: { durable?: boolean } = {}): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${randomUUID()}${TEMP_SUFFIX}`;
  try {
    if (options.durable) {
      const handle = await open(temp, "wx", mode);
      try {
        await handle.writeFile(text);
        await handle.sync();
      } finally {
        await handle.close();
      }
    } else {
      await writeFile(temp, text, { mode, flag: "wx" });
    }
    await rename(temp, path);
    if (options.durable) await syncFolder(dirname(path));
  } catch (error) {
    await rm(temp, { force: true });
    throw new Error(`could not write ${path}`, { cause: error });
  }
}

/** Flush a folder's entries (a rename) to disk; a platform that cannot open folders for that is left as it is. */
async function syncFolder(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY).catch(() => null);
  if (handle === null) return;
  try {
    await handle.sync().catch(() => undefined);
  } finally {
    await handle.close();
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
