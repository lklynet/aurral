import { execFileSync } from "node:child_process";
import { cp, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const HEADERS = `/*
  Content-Security-Policy: script-src 'self'; frame-ancestors 'none'
  X-Robots-Tag: noindex, nofollow
/assets/*
  Cache-Control: public, max-age=31536000, immutable
`;

const version = process.env.HOSTED_VERSION || "unknown";
const hosted = path.resolve("hosted");
const site = path.join(hosted, "site");

await rm(site, { recursive: true, force: true });
await cp(path.resolve("frontend/dist-hosted"), site, { recursive: true });
await writeFile(path.join(site, "_headers"), HEADERS);

console.log(`Deploying hosted build ${version} to music.aurral.org.`);
execFileSync("pnpm", ["exec", "wrangler", "deploy"], { cwd: hosted, stdio: "inherit" });
