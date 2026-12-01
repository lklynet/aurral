import { fileURLToPath } from "node:url";

export function resolveRuntimeEntry(baseUrl: string, relativeTsPath: string) {
  const target = baseUrl.endsWith(".mjs")
    ? `./${relativeTsPath.split("/").pop()!.replace(/\.ts$/, ".mjs")}`
    : relativeTsPath;
  return fileURLToPath(new URL(target, baseUrl));
}
