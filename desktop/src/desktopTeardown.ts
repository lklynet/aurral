import fs from "node:fs";
import path from "node:path";

export function removeLocalServerData(userData: string, dataDir: string) {
  const resolvedRoot = path.resolve(userData);
  const resolvedData = path.resolve(dataDir);
  if (
    resolvedData === resolvedRoot ||
    !resolvedData.startsWith(`${resolvedRoot}${path.sep}`) ||
    path.basename(resolvedData) !== "server"
  ) {
    throw new Error(`Refusing to remove unexpected server data path: ${resolvedData}`);
  }
  fs.rmSync(resolvedData, { recursive: true, force: true });
}
