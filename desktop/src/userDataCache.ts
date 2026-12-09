import fs from "node:fs";
import path from "node:path";

export const GPU_CACHE_MARKER_FILE = "gpu-cache-electron-version";

export const GPU_CACHE_DIRECTORIES = [
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GPUPersistentCache",
] as const;

export function clearStaleGpuCaches(userDataPath: string, electronVersion: string): boolean {
  if (!electronVersion.trim()) return false;
  const markerPath = path.join(userDataPath, GPU_CACHE_MARKER_FILE);
  try {
    const cached = fs.readFileSync(markerPath, "utf8").trim();
    if (cached === electronVersion) return false;
  } catch {}

  try {
    for (const dir of GPU_CACHE_DIRECTORIES) {
      fs.rmSync(path.join(userDataPath, dir), { recursive: true, force: true });
    }
    fs.mkdirSync(userDataPath, { recursive: true });
    fs.writeFileSync(markerPath, electronVersion);
    return true;
  } catch {
    return false;
  }
}
