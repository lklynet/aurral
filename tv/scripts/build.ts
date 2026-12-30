import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const repo = path.resolve(import.meta.dirname, "..", "..");
const tv = path.join(repo, "tv");
const web = path.join(tv, "stage", "assets", "web");
const release = path.join(tv, "release");
const version = process.env.AURRAL_VERSION ?? "0.0.0-dev";
const type = process.env.ANDROID_KEYSTORE ? "release" : "debug";

const run = (command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) =>
  execFileSync(command, args, { cwd, stdio: "inherit", env: { ...process.env, ...env } });

run("pnpm", ["--filter", "aurral-frontend", "run", "build:hosted"], repo, {
  VITE_APP_VERSION: version,
  VITE_RELEASE_CHANNEL: "stable",
});
fs.rmSync(web, { recursive: true, force: true });
fs.cpSync(path.join(repo, "frontend", "dist-hosted"), web, { recursive: true });

run("./gradlew", [`assemble${type === "release" ? "Release" : "Debug"}`, "--quiet"], tv, {
  ANDROID_HOME: process.env.ANDROID_HOME ?? path.join(os.homedir(), "Android", "Sdk"),
});
fs.rmSync(release, { recursive: true, force: true });
fs.mkdirSync(release);
const apk = path.join(release, `Aurral-${version}-android-tv.apk`);
fs.copyFileSync(path.join(tv, `build/outputs/apk/${type}/aurral-tv-${type}.apk`), apk);
console.log(`Built ${apk}`);
