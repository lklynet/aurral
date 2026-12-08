import fs from "node:fs";
import path from "node:path";

export const DEFAULT_MAX_LOG_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_LOG_FILES = 3;

export type RotatingLogWriter = {
  write: (chunk: Buffer | string) => void;
  end: () => void;
};

export function rotateLogFiles(filePath: string, maxFiles = DEFAULT_MAX_LOG_FILES): void {
  if (maxFiles <= 0) {
    fs.rmSync(filePath, { force: true });
    return;
  }
  const oldest = `${filePath}.${maxFiles}`;
  fs.rmSync(oldest, { force: true });
  for (let i = maxFiles - 1; i >= 1; i -= 1) {
    const from = `${filePath}.${i}`;
    const to = `${filePath}.${i + 1}`;
    if (fs.existsSync(from)) fs.renameSync(from, to);
  }
  if (fs.existsSync(filePath)) fs.renameSync(filePath, `${filePath}.1`);
}

export function createRotatingLogWriter(
  filePath: string,
  options: { maxBytes?: number; maxFiles?: number } = {},
): RotatingLogWriter {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_LOG_BYTES;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_LOG_FILES;

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let size = fs.statSync(filePath, { throwIfNoEntry: false })?.size ?? 0;
  if (size >= maxBytes) {
    rotateLogFiles(filePath, maxFiles);
    size = 0;
  }

  let fd: number | null = fs.openSync(filePath, "a");

  const rotateIfNeeded = (currentFd: number, incomingBytes: number): number | null => {
    if (size + incomingBytes <= maxBytes || size === 0) return currentFd;
    try {
      fs.closeSync(currentFd);
    } catch {}
    try {
      rotateLogFiles(filePath, maxFiles);
      size = 0;
      return fs.openSync(filePath, "a");
    } catch {
      return null;
    }
  };

  return {
    write: (chunk) => {
      if (fd === null) return;
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      if (buffer.length === 0) return;
      fd = rotateIfNeeded(fd, buffer.length);
      if (fd === null) return;
      try {
        fs.writeSync(fd, buffer);
        size += buffer.length;
      } catch {}
    },
    end: () => {
      if (fd === null) return;
      const closing = fd;
      fd = null;
      try {
        fs.closeSync(closing);
      } catch {}
    },
  };
}
