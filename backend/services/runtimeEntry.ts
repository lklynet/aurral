import { fileURLToPath } from "node:url";

export function resolveRuntimeEntry(baseUrl: string, relativeTsPath: string) {
  const fileName = relativeTsPath.split("/").pop() ?? relativeTsPath;
  const target = baseUrl.endsWith(".mjs")
    ? `./${fileName.replace(/\.ts$/, ".mjs")}`
    : relativeTsPath;
  return fileURLToPath(new URL(target, baseUrl));
}
