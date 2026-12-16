import { execFileSync } from "node:child_process";
import { cp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_HOSTED_CHANNEL, isHostedChannel } from "../lib/hostedChannel.ts";

const HEADERS = `/*
  Content-Security-Policy: script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'none'
  X-Robots-Tag: noindex, nofollow
/assets/*
  Cache-Control: public, max-age=31536000, immutable
`;

const rawChannel = process.env.HOSTED_CHANNEL || DEFAULT_HOSTED_CHANNEL;
if (!isHostedChannel(rawChannel)) {
  throw new Error(`Invalid HOSTED_CHANNEL: ${rawChannel}`);
}

const version = process.env.HOSTED_VERSION || "unknown";
const hosted = path.resolve("hosted");
const site = path.join(hosted, "site");
const channelConfig = `wrangler.${rawChannel}.jsonc`;
const deployRouter = process.env.HOSTED_DEPLOY_ROUTER !== "0";

await rm(site, { recursive: true, force: true });
await cp(path.resolve("frontend/dist-hosted"), site, { recursive: true });
await writeFile(path.join(site, "_headers"), HEADERS);

console.log(`Deploying hosted ${rawChannel} build ${version} (aurral-music-${rawChannel}).`);
execFileSync("pnpm", ["exec", "wrangler", "deploy", "-c", channelConfig], {
  cwd: hosted,
  stdio: "inherit",
});

if (deployRouter) {
  console.log("Deploying hosted router (music.aurral.org).");
  execFileSync("pnpm", ["exec", "wrangler", "deploy", "-c", "wrangler.jsonc"], {
    cwd: hosted,
    stdio: "inherit",
  });
}
