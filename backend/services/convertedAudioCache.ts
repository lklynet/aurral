import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveAurralDataDir } from "../config/data-dir.ts";

const MAX_CACHE_BYTES = 1024 ** 3;

/** Converted copies of audio files, dropped least recently used past a size limit. */
export function convertedAudioCache(folder: string) {
  const dir = path.join(resolveAurralDataDir(), folder);
  const partials = new Set<string>();

  async function prune(keep: string, maxBytes: number) {
    const names = await fs.readdir(dir);
    const files = (
      await Promise.all(
        names.map(async (name) => {
          const file = path.join(dir, name);
          const stat = await fs.stat(file).catch(() => null);
          return stat ? [{ file, size: stat.size, usedAt: stat.atimeMs }] : [];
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

  return {
    /** Where the copy of this version of `source` goes, and whether it's there. */
    async find(source: string, suffix: string) {
      const stat = await fs.stat(source);
      const key = createHash("sha256")
        .update(`${source}\0${stat.size}\0${stat.mtimeMs}`)
        .digest("hex");
      const target = path.join(dir, `${key}.${suffix}`);
      try {
        const cached = await fs.stat(target);
        await fs.utimes(target, new Date(), cached.mtime);
        return { target, cached: true };
      } catch {}
      await fs.mkdir(dir, { recursive: true });
      return { target, cached: false };
    },

    /** Keeps what `fill` writes to the path it's given, unless it rejects. */
    async add(
      target: string,
      fill: (partial: string) => Promise<void>,
      maxBytes = MAX_CACHE_BYTES,
    ) {
      const partial = `${target}.${randomUUID()}.part`;
      partials.add(partial);
      try {
        await fill(partial);
        await fs.rename(partial, target);
      } catch (error) {
        await fs.rm(partial, { force: true });
        throw error;
      } finally {
        partials.delete(partial);
      }
      await prune(target, maxBytes).catch(() => {});
    },
  };
}
