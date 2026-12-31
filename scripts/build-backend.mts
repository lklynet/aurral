import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(repoRoot, "backend", "dist");

await build({
  configFile: false,
  logLevel: "warn",
  build: {
    ssr: true,
    outDir,
    emptyOutDir: true,
    target: "node22",
    minify: true,
    rollupOptions: {
      input: {
        server: path.join(repoRoot, "backend", "server.ts"),
        backgroundWorkerProcess: path.join(
          repoRoot,
          "backend",
          "services",
          "backgroundWorkerProcess.ts",
        ),
        libraryWatchProcessChild: path.join(
          repoRoot,
          "backend",
          "services",
          "libraryWatchProcessChild.ts",
        ),
        profileAnalyzer: path.join(
          repoRoot,
          "backend",
          "services",
          "audioProfiles",
          "profileAnalyzer.ts",
        ),
        pluginRunner: path.join(repoRoot, "backend", "services", "plugins", "pluginRunner.ts"),
        resetAdminPassword: path.join(repoRoot, "backend", "scripts", "resetAdminPassword.ts"),
        databaseCompactor: path.join(repoRoot, "backend", "services", "databaseCompactor.ts"),
      },
      external: (id) => !id.startsWith(".") && !path.isAbsolute(id),
      output: {
        format: "es",
        entryFileNames: "[name].mjs",
        chunkFileNames: "[name]-[hash].mjs",
      },
    },
  },
});

for (const asset of [
  ["backend", "services", "plugins", "plugin-api.md"],
  ["backend", "services", "plugins", "aurral-plugin.d.ts"],
] as const) {
  fs.copyFileSync(path.join(repoRoot, ...asset), path.join(outDir, path.basename(asset.join("/"))));
}
