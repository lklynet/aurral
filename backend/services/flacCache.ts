import { spawn } from "node:child_process";
import { convertedAudioCache } from "./convertedAudioCache.ts";

const cache = convertedAudioCache("flac-cache");
const pending = new Map<string, Promise<string>>();
const OUTPUT_ARGS = {
  flac: ["-c:a", "flac", "-f", "flac"],
  // Older ffmpeg releases mux FLAC into MP4 only with -strict experimental.
  mp4: ["-c:a", "copy", "-strict", "experimental", "-f", "mp4", "-movflags", "+faststart"],
};
type FlacContainer = keyof typeof OUTPUT_ARGS;

async function convert(source: string, output: string, container: FlacContainer) {
  const child = spawn(
    "ffmpeg",
    [
      ...["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i", source],
      ...["-map", "0:a:0", "-vn", ...OUTPUT_ARGS[container], output],
    ],
    { stdio: ["ignore", "ignore", "ignore"] },
  );
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  if (code !== 0) throw new Error(`ffmpeg exited with ${code} converting ${source}`);
}

async function cachedCopy(source: string, container: FlacContainer, maxBytes?: number) {
  const { target, cached } = await cache.find(source, container);
  if (!cached) await cache.add(target, (output) => convert(source, output, container), maxBytes);
  return target;
}

export function flacCopy(source: string, container: FlacContainer, maxBytes?: number) {
  const id = `${container}\0${source}`;
  const existing = pending.get(id);
  if (existing) return existing;
  const next = cachedCopy(source, container, maxBytes).finally(() => pending.delete(id));
  pending.set(id, next);
  return next;
}
