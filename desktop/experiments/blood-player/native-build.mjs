import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "vite-plus";
const result = await build({
  configFile: false,
  publicDir: false,
  envFile: false,
  logLevel: "error",
  // The isolated launcher has no browser profile. Never persist the client
  // token or callback state to the user's Node storage.
  define: { localStorage: "accountStore", sessionStorage: "accountStore" },
  build: {
    write: false,
    target: "node22",
    minify: false,
    ssr: fileURLToPath(new URL("./native.mjs", import.meta.url)),
    rolldownOptions: { external: /^node:/ },
  },
});
const bundle = [result]
  .flat()
  .flatMap((r) => r.output)
  .find((chunk) => chunk.isEntry);
writeFileSync(
  process.argv[2],
  `const accountStore={
  values:new Map(),
  getItem(key){return this.values.get(key)??null},
  setItem(key,value){this.values.set(key,String(value))},
  removeItem(key){this.values.delete(key)}
};\n` + bundle.code,
);
