import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "vite-plus";

// Settings search only consumes ids, labels, permissions and keywords. Exclude React icon components.
const result = await build({
  configFile: false,
  publicDir: false,
  envFile: false,
  logLevel: "error",
  plugins: [
    {
      name: "blood-settings-icons",
      enforce: "pre",
      resolveId(id, importer) {
        if (importer?.endsWith("/Settings/settingsSections.ts") && id.endsWith("/components/icons"))
          return "\0settings-icons";
      },
      load(id) {
        if (id === "\0settings-icons")
          return "Activity Bell Database Download Globe Headphones Laptop Library Monitor Puzzle User Users"
            .split(" ")
            .map((n) => "export const " + n + "='" + n + "'")
            .join(";\n");
      },
    },
  ],
  build: {
    write: false,
    target: "es2022",
    minify: false,
    lib: {
      entry: fileURLToPath(new URL("./shared.mjs", import.meta.url)),
      formats: ["iife"],
      name: "AurralSharedSetup",
    },
  },
});
const chunk = [result]
  .flat()
  .flatMap((item) => item.output)
  .find((item) => item.type === "chunk" && item.isEntry);
if (Object.keys(chunk.modules).some((id) => id.includes("/node_modules/react/")))
  throw Error("React cannot run in JavaScriptCore.");
writeFileSync(process.argv[2], chunk.code);
