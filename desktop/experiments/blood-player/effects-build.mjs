import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "vite-plus";

// Only the two Canvas functions from OrbitVisualizer are needed. Keep React,
// its hooks and the UI out of the optional renderer bundle.
const source = fileURLToPath(
  new URL("../../../frontend/src/components/OrbitVisualizer.tsx", import.meta.url),
);
const result = await build({
  configFile: false,
  publicDir: false,
  envFile: false,
  logLevel: "error",
  plugins: [
    {
      name: "aurral-orbit-canvas",
      enforce: "pre",
      load(id) {
        if (id !== source) return;
        const module = readFileSync(source, "utf8");
        const start = module.indexOf("const turn =");
        const end = module.indexOf("export default function OrbitVisualizer");
        if (start < 0 || end < start) throw Error("The Orbit painter has changed");
        return [
          'import { formatPlaybackTime } from "../utils/playbackTime.ts";',
          'import { jumpTrail, orbitCurve, orbitPoint } from "../utils/smartRepeat/orbit.ts";',
          module.slice(start, end),
          "export {createOrbit};",
        ].join("\n");
      },
    },
  ],
  build: {
    write: false,
    target: "es2022",
    minify: true,
    lib: {
      entry: fileURLToPath(new URL("./effects.mjs", import.meta.url)),
      formats: ["iife"],
      name: "AurralEffects",
    },
  },
});
const chunk = [result]
  .flat()
  .flatMap((item) => item.output)
  .find((item) => item.type === "chunk" && item.isEntry);
if (Object.keys(chunk.modules).some((id) => id.includes("/node_modules/react/")))
  throw Error("Unexpected React import");
writeFileSync(process.argv[2], chunk.code);
