import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const dir = resolve(import.meta.dirname, "../.scratch/blood");
mkdirSync(dir, { recursive: true });
execFileSync(
  "blood",
  [
    "build",
    "audio.power",
    "--emit",
    "cdylib",
    "--target",
    "wasm32",
    "--opt",
    "3",
    "-o",
    resolve(dir, "audio.wasm"),
  ],
  {
    cwd: resolve(import.meta.dirname, "bench-blood"),
    env: { ...process.env, BLOOD_DB: resolve(dir, "store") },
    stdio: "inherit",
  },
);
await import("./bench-blood/verify.mjs");
await import("./bench-blood/bench.mjs");
