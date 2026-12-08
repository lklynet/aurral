import module from "node:module";
import os from "node:os";
import path from "node:path";

export function enableMainCompileCache(): void {
  try {
    // AppImage mounts at a new path each launch, so a path-keyed cache misses every time.
    if (process.env.APPIMAGE) return;
    const cacheRoot =
      process.platform === "linux"
        ? process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache")
        : os.tmpdir();
    module.enableCompileCache(path.join(cacheRoot, "aurral", "compile-cache"));
  } catch {}
}
