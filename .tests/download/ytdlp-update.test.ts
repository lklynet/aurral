import "../helpers/nodeExecutables.ts";
import { afterAll, beforeEach, test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { planZip, zipStream } from "../../backend/services/zip.ts";

const [state, { updatedYtdlp, updateYtdlp }, { resolveAurralDataDir }] = await setupIsolatedBackend(
  "ytdlp-update",
  () => import("../../backend/services/ytdlpUpdate.ts"),
  () => import("../../backend/config/data-dir.ts"),
);

const binDir = path.join(state.baseDir, "bin");
const updates = path.join(resolveAurralDataDir(), "yt-dlp");
const previousPath = process.env.PATH;
const script = (version: string) =>
  `#!${process.execPath}\nconsole.log(${JSON.stringify(version)});\n`;

async function writeBinary(file: string, version: string) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, script(version));
  await chmod(file, 0o755);
}

const installed = () => (existsSync(updates) ? readdirSync(updates).sort() : []);
const updated = (version: string) =>
  path.join(updates, version, process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");

type Release = { version: string; file?: string; sums?: string };
let requests: string[] = [];

function serveRelease({ version, file = script(version), sums }: Release) {
  const digest = createHash("sha256").update(file).digest("hex");
  const base = `https://github.com/yt-dlp/yt-dlp/releases`;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    requests.push(url);
    if (url === `${base}/latest`)
      return new Response(null, { status: 302, headers: { location: `${base}/tag/${version}` } });
    if (url === `${base}/download/${version}/SHA2-256SUMS`)
      return new Response(sums ?? `${"0".repeat(64)}  yt-dlp.exe\n${digest}  yt-dlp\n`);
    if (url === `${base}/download/${version}/yt-dlp`) return new Response(file);
    return new Response("missing", { status: 404 });
  });
}

beforeEach(async () => {
  requests = [];
  process.env.AURRAL_YTDLP_ASSET = "yt-dlp";
  process.env.PATH = `${binDir}${path.delimiter}${previousPath || ""}`;
  await rm(updates, { recursive: true, force: true });
  await writeBinary(path.join(binDir, "yt-dlp"), "2026.09.30");
});

afterAll(async () => {
  delete process.env.AURRAL_YTDLP_ASSET;
  process.env.PATH = previousPath;
  await cleanupIsolatedState(state);
});

test("Aurral uses a newer yt-dlp and keeps only the last one it replaced", async () => {
  serveRelease({ version: "2026.11.23" });
  await updateYtdlp();
  assert.equal(updatedYtdlp(), updated("2026.11.23"));

  serveRelease({ version: "2026.12.01" });
  await updateYtdlp();
  assert.equal(updatedYtdlp(), updated("2026.12.01"));
  requests = [];
  await updateYtdlp();
  assert.deepEqual(installed(), ["2026.11.23", "2026.12.01"]);
  assert.equal(requests.length, 1);

  serveRelease({ version: "2026.12.09" });
  await updateYtdlp();
  await updateYtdlp();
  assert.equal(updatedYtdlp(), updated("2026.12.09"));
  assert.deepEqual(installed(), ["2026.12.01", "2026.12.09"]);
});

for (const { name, release } of [
  { name: "is the one it came with", release: { version: "2026.09.30" } },
  {
    name: "fails its checksum",
    release: { version: "2026.11.23", sums: `${"0".repeat(64)}  yt-dlp\n` },
  },
  {
    name: "does not run",
    release: { version: "2026.11.23", file: `#!${process.execPath}\nprocess.exit(1);\n` },
  },
  {
    name: "runs as another version",
    release: { version: "2026.11.23", file: script("2026.01.01") },
  },
  { name: "is not a version", release: { version: "nightly" } },
] satisfies { name: string; release: Release }[]) {
  test(`Aurral keeps its own yt-dlp when the latest release ${name}`, async () => {
    serveRelease(release);
    await updateYtdlp();
    assert.equal(updatedYtdlp(), undefined);
    assert.deepEqual(installed(), []);
  });
}

test("Aurral keeps the yt-dlp it downloaded while GitHub cannot be reached", async () => {
  await writeBinary(updated("2026.11.23"), "2026.11.23");
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
  await updateYtdlp();
  assert.equal(updatedYtdlp(), updated("2026.11.23"));
});

test("a new Aurral build's yt-dlp replaces an older downloaded one a download may still run", async () => {
  await writeBinary(updated("2026.08.19"), "2026.08.19");
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
  await updateYtdlp();
  await updateYtdlp();
  assert.equal(updatedYtdlp(), undefined);
  assert.equal(readFileSync(updated("2026.08.19"), "utf8"), script("2026.08.19"));
});

test("going back to an older Aurral build downloads the yt-dlp it had replaced again", async () => {
  await writeBinary(updated("2026.11.23"), "2026.11.23");
  if (process.platform === "win32") {
    await writeFile(path.join(updates, "2026.11.23", ".replaced"), "");
  } else {
    await chmod(updated("2026.11.23"), 0o644);
  }
  serveRelease({ version: "2026.11.23" });
  await updateYtdlp();
  assert.equal(updatedYtdlp(), updated("2026.11.23"));
});

test("Aurral leaves the admin's own yt-dlp alone", async () => {
  delete process.env.AURRAL_YTDLP_ASSET;
  await writeBinary(updated("2026.11.23"), "2026.11.23");
  serveRelease({ version: "2026.12.01" });
  await updateYtdlp();
  assert.deepEqual(requests, []);
  assert.equal(updatedYtdlp(), undefined);
});

test("Aurral extracts Desktop zip bundles and verifies their checksum", async () => {
  process.env.AURRAL_YTDLP_ASSET = "yt-dlp_macos.zip";
  const stageDir = path.join(state.baseDir, "zip-stage");
  await mkdir(path.join(stageDir, "_internal"), { recursive: true });
  const exeSrc = path.join(stageDir, "yt-dlp_macos");
  const libSrc = path.join(stageDir, "_internal", "helper.txt");
  await writeFile(exeSrc, script("2026.12.02"));
  await writeFile(libSrc, "ok");

  const plan = await planZip([
    { name: "yt-dlp_macos", path: exeSrc },
    { name: "_internal/helper.txt", path: libSrc },
  ]);
  const chunks: Uint8Array[] = [];
  for await (const chunk of zipStream(plan)) {
    if (chunk instanceof Uint8Array) chunks.push(chunk);
  }
  const zipBuffer = Buffer.concat(chunks);
  const digest = createHash("sha256").update(zipBuffer).digest("hex");
  const base = "https://github.com/yt-dlp/yt-dlp/releases";

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url === `${base}/latest`)
      return new Response(null, { status: 302, headers: { location: `${base}/tag/2026.12.02` } });
    if (url === `${base}/download/2026.12.02/SHA2-256SUMS`)
      return new Response(`${digest}  yt-dlp_macos.zip\n`);
    if (url === `${base}/download/2026.12.02/yt-dlp_macos.zip`) return new Response(zipBuffer);
    return new Response("missing", { status: 404 });
  });

  await updateYtdlp();
  assert.equal(updatedYtdlp(), updated("2026.12.02"));
  assert.equal(
    readFileSync(path.join(updates, "2026.12.02", "_internal", "helper.txt"), "utf8"),
    "ok",
  );
});
