import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveAurralDataDir } from "../config/data-dir.ts";

const DEFAULT_MAX_CACHE_BYTES = 1024 ** 3;
const MAX_WRITER_BACKLOG_BYTES = 16 * 1024 * 1024;
const partials = new Set<string>();

function cacheDir(override?: string) {
  return override ?? path.join(resolveAurralDataDir(), "transcode-cache");
}

function cacheKey(
  source: string,
  size: number,
  mtimeMs: number,
  format: string,
  bitrateKbps: number,
) {
  return createHash("sha256")
    .update(`${source}\0${size}\0${mtimeMs}\0${format}\0${bitrateKbps}`)
    .digest("hex");
}

async function prune(dir: string, keep: string, maxBytes: number) {
  const names = await fs.readdir(dir).catch(() => []);
  const files = (
    await Promise.all(
      names.map(async (name) => {
        const file = path.join(dir, name);
        const stat = await fs.stat(file).catch(() => null);
        return stat?.isFile() ? [{ file, size: stat.size, usedAt: stat.atimeMs }] : [];
      }),
    )
  ).flat();
  let total = files.reduce((sum, entry) => sum + entry.size, 0);
  const evictable = files
    .filter((entry) => entry.file !== keep && !partials.has(entry.file))
    .sort((left, right) => left.usedAt - right.usedAt);
  for (const entry of evictable) {
    if (total <= maxBytes) break;
    await fs.rm(entry.file, { force: true });
    total -= entry.size;
  }
}

export async function findCachedTranscode(
  source: string,
  format: string,
  bitrateKbps: number,
  options?: { cacheDir?: string },
): Promise<{ target: string; hit: boolean } | null> {
  const stat = await fs.stat(source).catch(() => null);
  if (!stat?.isFile()) return null;
  const dir = cacheDir(options?.cacheDir);
  const target = path.join(
    dir,
    `${cacheKey(source, stat.size, stat.mtimeMs, format, bitrateKbps)}.${format}`,
  );
  const cached = await fs.stat(target).catch(() => null);
  if (cached?.isFile() && cached.size > 0) {
    await fs.utimes(target, new Date(), cached.mtime).catch(() => {});
    return { target, hit: true };
  }
  return { target, hit: false };
}

export type TranscodeCacheWriter = {
  write: (chunk: Buffer) => void;
  commit: () => Promise<void>;
  abort: () => Promise<void>;
};

export async function openTranscodeCacheWriter(
  target: string,
  maxBytes = DEFAULT_MAX_CACHE_BYTES,
): Promise<TranscodeCacheWriter | null> {
  const dir = path.dirname(target);
  try {
    await fs.mkdir(dir, { recursive: true });
  } catch {
    return null;
  }
  const partial = `${target}.${randomUUID().slice(0, 8)}.part`;
  partials.add(partial);
  let stream: WriteStream | null = createWriteStream(partial);
  let broken = false;
  let bytesWritten = 0;

  const markBroken = () => {
    if (broken) return;
    broken = true;
    stream?.destroy();
    stream = null;
    partials.delete(partial);
    void fs.rm(partial, { force: true }).catch(() => {});
  };
  stream.on("error", markBroken);

  return {
    write(chunk: Buffer) {
      if (broken || !stream) return;
      if (stream.writableLength > MAX_WRITER_BACKLOG_BYTES) {
        markBroken();
        return;
      }
      bytesWritten += chunk.byteLength;
      stream.write(chunk);
    },
    async commit() {
      const current = stream;
      stream = null;
      if (broken || !current || bytesWritten === 0) {
        markBroken();
        return;
      }
      try {
        await new Promise<void>((resolve, reject) => {
          current.once("error", reject);
          current.end(resolve);
        });
        await fs.rename(partial, target);
        partials.delete(partial);
        void prune(dir, target, maxBytes).catch(() => {});
      } catch {
        partials.delete(partial);
        await fs.rm(partial, { force: true }).catch(() => {});
      }
    },
    async abort() {
      broken = true;
      const current = stream;
      stream = null;
      if (current) {
        current.destroy();
      }
      partials.delete(partial);
      await fs.rm(partial, { force: true }).catch(() => {});
    },
  };
}
