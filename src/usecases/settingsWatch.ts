// Reloads settings when settings.yaml changes on disk, the way SIGHUP does (W6). Without it an edited file was
// silently ignored until a SIGHUP or a restart, and the worker kept running the old provider order.
// The watch polls the file's modification time and size (portable, no fs.watch quirks on editors that replace the file).
import { stat } from "node:fs/promises";

export interface FileStamp {
  mtimeMs: number;
  size: number;
}

export type ReadStamp = (path: string) => Promise<FileStamp | null>;

/** The file's modification time and size, or null when it cannot be read (missing, mid-replace). */
export async function stampOf(path: string): Promise<FileStamp | null> {
  try {
    const info = await stat(path);
    return { mtimeMs: info.mtimeMs, size: info.size };
  } catch {
    return null;
  }
}

function sameStamp(a: FileStamp, b: FileStamp): boolean {
  return a.mtimeMs === b.mtimeMs && a.size === b.size;
}

export interface SettingsWatch {
  /** Compare the file with the last stamp now; calls onChange once per change. Exposed for tests. */
  check(): Promise<void>;
  stop(): void;
}

/**
 * Calls `onChange` when the file's stamp differs from the one seen at start (or at the last change). A file that
 * cannot be read keeps the last stamp, so a replace in progress does not count as a change twice.
 */
export function watchSettings(path: string, everyMs: number, onChange: () => void, readStamp: ReadStamp = stampOf): SettingsWatch {
  let last: FileStamp | null = null;
  let checking = false;
  const ready = readStamp(path).then((stamp) => {
    last = stamp;
  });
  const check = async () => {
    await ready;
    if (checking) return;
    checking = true;
    try {
      const now = await readStamp(path);
      if (now === null) return;
      // A file that was unreadable at start and appears later is a change too.
      if (last !== null && sameStamp(last, now)) return;
      last = now;
      onChange();
    } finally {
      checking = false;
    }
  };
  const timer = setInterval(() => {
    void check();
  }, everyMs);
  timer.unref();
  return { check, stop: () => clearInterval(timer) };
}
