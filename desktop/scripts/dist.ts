import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { nightlyAppVersion, parseNightlyVersion } from "../../lib/release-version.ts";

type Download = { url: string; sha256: string; files: string[] };

const RIEDL = "https://ffmpeg.martin-riedl.de/download";
const GYAN = "https://github.com/GyanD/codexffmpeg/releases/download/9.1";

const FFMPEG: Record<string, Download[]> = {
  "darwin-arm64": [
    {
      url: `${RIEDL}/macos/arm64/1795207104_9.1/ffmpeg.zip`,
      sha256: "1f66e9a690a7f1c9e60b012379f8869c11818d1797f45b21dbb2f2564ba61ae1",
      files: ["ffmpeg"],
    },
  ],
  "darwin-x64": [
    {
      url: `${RIEDL}/macos/amd64/1795212433_9.1/ffmpeg.zip`,
      sha256: "35b3d82cccc2c1d644d49d15f5e57eb913a08ef68f798042c90eecec62c51f1e",
      files: ["ffmpeg"],
    },
  ],
  "win32-x64": [
    {
      url: `${GYAN}/ffmpeg-9.1-essentials_build.zip`,
      sha256: "b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd",
      files: ["ffmpeg-9.1-essentials_build/bin/ffmpeg.exe"],
    },
  ],
};

const YTDLP: Record<string, { asset: string; onedir?: string }> = {
  "darwin-arm64": { asset: "yt-dlp_macos.zip", onedir: "yt-dlp_macos" },
  "darwin-x64": { asset: "yt-dlp_macos.zip", onedir: "yt-dlp_macos" },
  "linux-x64": { asset: "yt-dlp_linux" },
  "linux-arm64": { asset: "yt-dlp_linux_aarch64" },
  "win32-x64": { asset: "yt-dlp_win.zip", onedir: "yt-dlp.exe" },
};

const NODE_ARCHIVES: Record<string, string> = {
  "linux-x64": "linux-x64.tar.xz",
  "linux-arm64": "linux-arm64.tar.xz",
  "darwin-arm64": "darwin-arm64.tar.xz",
  "darwin-x64": "darwin-x64.tar.xz",
};

const LIPO_ARCHS: Record<string, string> = { "darwin-arm64": "arm64", "darwin-x64": "x86_64" };
const FAT_MACH_O = [0xcafebabe, 0xcafebabf];

const FONTS: Download[] = [
  {
    url: "https://github.com/dejavu-fonts/dejavu-fonts/releases/download/version_2_37/dejavu-fonts-ttf-2.37.zip",
    sha256: "7576310b219e04159d35ff61dd4a4ec4cdba4f35c00e002a136f00e96a908b0a",
    files: ["dejavu-fonts-ttf-2.37/ttf/DejaVuSans-Bold.ttf"],
  },
  {
    url: "https://raw.githubusercontent.com/notofonts/noto-cjk/Sans2.004/Sans/OTC/NotoSansCJK-Bold.ttc",
    sha256: "faa5f3656a78b2e2d450d27fe8382c778bc2b6bb5ea29c986664a6a435056ceb",
    files: [],
  },
  {
    url: "https://raw.githubusercontent.com/googlefonts/noto-emoji/v2.051/fonts/NotoColorEmoji.ttf",
    sha256: "72a635cb3d2f3524c51620cdde406b217204e8a6a06c6a096ff8ed4b5fd6e27b",
    files: [],
  },
];

const FFMPEG_LICENSE = {
  url: "https://raw.githubusercontent.com/FFmpeg/FFmpeg/n9.1/COPYING.GPLv3",
  sha256: "8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903",
};
const FFMPEG_BUILDS: Partial<Record<NodeJS.Platform, string>> = {
  linux: "https://github.com/wader/static-ffmpeg",
  darwin: "https://git.martin-riedl.de/ffmpeg/build-script",
  win32: "https://www.gyan.dev/ffmpeg/builds/",
};
const FONT_LICENSES = {
  "dejavu-fonts.txt": {
    url: "https://raw.githubusercontent.com/dejavu-fonts/dejavu-fonts/version_2_37/LICENSE",
    sha256: "7a083b136e64d064794c3419751e5c7dd10d2f64c108fe5ba161eae5e5958a93",
  },
  "noto-fonts.txt": {
    url: "https://raw.githubusercontent.com/googlefonts/noto-emoji/v2.051/fonts/LICENSE",
    sha256: "6a73f9541c2de74158c0e7cf6b0a58ef774f5a780bf191f2d7ec9cc53efe2bf2",
  },
};

const PREBUILD_PACKAGES = ["better-sqlite3", "bcrypt"];
const UNUSED_AT_RUNTIME = [
  "better-sqlite3/binding.gyp",
  "better-sqlite3/deps",
  "better-sqlite3/src",
  "node-addon-api",
  "youtubei.js/bundle",
];
const UNUSED_FILES = /\.(?:map|d\.[cm]?ts)$/;

const repo = path.resolve(import.meta.dirname, "..", "..");
const desktop = path.join(repo, "desktop");
const server = path.join(desktop, "build", "server");
const bin = path.join(server, "bin");
const licenses = path.join(server, "licenses");
const packaging = path.join(repo, "packaging", "server");
const cache = path.join(desktop, "build", "downloads");
const target = `${process.platform}-${process.arch}`;
const isWindows = process.platform === "win32";
const bundlesNode = process.platform === "linux";
const exe = isWindows ? ".exe" : "";
const version = process.env.AURRAL_VERSION ?? "0.0.0-dev";
const dockerfile = fs.readFileSync(path.join(repo, "Dockerfile"), "utf8");
const ytdlpTag = /yt-dlp\/yt-dlp\/releases\/download\/([^/]+)\//.exec(dockerfile)?.[1];
if (!ytdlpTag) throw new Error("No yt-dlp version in the Dockerfile");
const nightly = parseNightlyVersion(version);
const publish = process.argv.includes("--publish") ? "always" : "never";
const signAdHoc = process.platform === "darwin" && !process.env.CSC_LINK;
const SIGNING_ENV = [
  "CSC_LINK",
  "CSC_KEY_PASSWORD",
  "APPLE_ID",
  "APPLE_APP_SPECIFIC_PASSWORD",
  "APPLE_TEAM_ID",
  "APPLE_API_KEY",
  "APPLE_API_KEY_ID",
  "APPLE_API_ISSUER",
];
// CI passes a missing secret as "", and electron-builder reads an empty CSC_LINK as a path.
const signingEnv = Object.fromEntries(
  SIGNING_ENV.map((name) => [name, process.env[name] || undefined]),
);

const run = (command: string, args: string[], cwd = repo, env: NodeJS.ProcessEnv = {}) =>
  execFileSync(command, args, {
    cwd,
    stdio: "inherit",
    shell: isWindows && command === "pnpm",
    env: { ...process.env, ...env },
  });

// GitHub and Apple's timestamp service, which signing calls for every file, can
// drop out for a minute or two. electron-builder gives up on signing sooner.
const RETRY_DELAYS_MS = process.env.CI ? [30_000, 120_000] : [];

const withRetries = async <T>(name: string, task: () => T | Promise<T>) => {
  for (const delay of RETRY_DELAYS_MS) {
    try {
      return await task();
    } catch (error) {
      console.warn(`${name} failed, trying again in ${delay / 1000}s:`, error);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  return task();
};

const lookup = <T>(table: Partial<Record<string, T>>, name: string, key = target) => {
  const value = table[key];
  if (value === undefined) throw new Error(`No ${name} build for ${key}`);
  return value;
};

const sha256Of = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

const fetchFile = (url: string) =>
  withRetries(url, async () => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
    return Buffer.from(await response.arrayBuffer());
  });

const download = async (url: string, sha256: string) => {
  const file = path.join(cache, `${sha256.slice(0, 16)}-${path.basename(new URL(url).pathname)}`);
  if (fs.existsSync(file) && sha256Of(file) === sha256) return file;
  const content = await fetchFile(url);
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(file, content);
  const actual = sha256Of(file);
  if (actual !== sha256) {
    fs.rmSync(file);
    throw new Error(`Checksum mismatch for ${url}: expected ${sha256}, got ${actual}`);
  }
  return file;
};

const checksumFrom = async (sumsUrl: string, name: string) => {
  const line = (await fetchFile(sumsUrl))
    .toString()
    .split("\n")
    .map((entry) => entry.trim().split(/\s+/))
    .find(([, file]) => file === name);
  if (!line?.[0] || !/^[0-9a-f]{64}$/.test(line[0])) throw new Error(`No checksum for ${name}`);
  return line[0];
};

// Git Bash puts GNU tar first on PATH, and it can't read zips or drive-letter paths.
const windowsTar = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");

const unpack = (archive: string) => {
  const scratch = fs.mkdtempSync(path.join(cache, "extract-"));
  if (archive.endsWith(".zip") && !isWindows) run("unzip", ["-q", "-o", archive, "-d", scratch]);
  else run(isWindows ? windowsTar : "tar", ["-xf", archive, "-C", scratch]);
  return scratch;
};

const extract = (archive: string, files: string[], folder = bin) => {
  const scratch = unpack(archive);
  for (const file of files) {
    const output = path.join(folder, path.basename(file));
    fs.copyFileSync(path.join(scratch, file), output);
    fs.chmodSync(output, 0o755);
  }
  fs.rmSync(scratch, { recursive: true });
};

const stageNode = async () => {
  const nodeVersion = fs.readFileSync(path.join(repo, ".nvmrc"), "utf8").trim();
  const name = `node-v${nodeVersion}-${lookup(NODE_ARCHIVES, "Node")}`;
  const base = `https://nodejs.org/dist/v${nodeVersion}`;
  const archive = await download(
    `${base}/${name}`,
    await checksumFrom(`${base}/SHASUMS256.txt`, name),
  );
  const folder = name.replace(/\.(?:tar\.gz|tar\.xz|zip)$/, "");
  extract(archive, [`${folder}/bin/node`, `${folder}/LICENSE`]);
  fs.mkdirSync(licenses, { recursive: true });
  fs.renameSync(path.join(bin, "LICENSE"), path.join(licenses, "node.txt"));
};

const isFatMachO = (file: string) => {
  const head = Buffer.alloc(4);
  const fd = fs.openSync(file, "r");
  fs.readSync(fd, head, 0, 4, 0);
  fs.closeSync(fd);
  return FAT_MACH_O.includes(head.readUInt32BE(0));
};

const relink = (link: string, target: string) => {
  fs.rmSync(link, { recursive: true, force: true });
  fs.symlinkSync(target, link);
};

// yt-dlp's macOS zip stores the framework's symlinks as copies, which codesign rejects.
const restoreFrameworkLinks = (internal: string) => {
  const framework = path.join(internal, "Python.framework");
  const versions = path.join(framework, "Versions");
  const version = fs.readdirSync(versions).find((entry) => entry !== "Current");
  if (!version) throw new Error("No Python version in yt-dlp's framework");
  relink(path.join(versions, "Current"), version);
  for (const entry of ["Python", "Resources"]) {
    relink(path.join(framework, entry), path.join("Versions", "Current", entry));
  }
  relink(
    path.join(internal, "Python"),
    path.join("Python.framework", "Versions", "Current", "Python"),
  );
};

const thinUniversalBinaries = (dir: string) => {
  const arch = lookup(LIPO_ARCHS, "lipo");
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    if (entry.isFile() && isFatMachO(file)) run("lipo", [file, "-thin", arch, "-output", file]);
  }
};

const stageYtdlp = async () => {
  const { asset, onedir } = lookup(YTDLP, "yt-dlp");
  const base = `https://github.com/yt-dlp/yt-dlp/releases/download/${ytdlpTag}`;
  const file = await download(
    `${base}/${asset}`,
    await checksumFrom(`${base}/SHA2-256SUMS`, asset),
  );
  const output = path.join(bin, `yt-dlp${exe}`);
  if (!onedir) {
    fs.copyFileSync(file, output);
    fs.chmodSync(output, 0o755);
    return;
  }
  const scratch = unpack(file);
  fs.renameSync(path.join(scratch, onedir), output);
  fs.renameSync(path.join(scratch, "_internal"), path.join(bin, "_internal"));
  fs.rmSync(scratch, { recursive: true });
  if (process.platform === "darwin") {
    restoreFrameworkLinks(path.join(bin, "_internal"));
    thinUniversalBinaries(bin);
  }
};

// Linux shares the Docker image's build, so there is one version to update.
const copyDockerFfmpeg = () => {
  const image = /^FROM (mwader\/static-ffmpeg:\S+) AS ffmpeg$/m.exec(dockerfile)?.[1];
  if (!image) throw new Error("No static-ffmpeg image in the Dockerfile");
  const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
  const create = () => {
    try {
      return docker("create", `mirror.gcr.io/${image}`);
    } catch {
      return docker("create", image);
    }
  };
  const container = create();
  try {
    docker("cp", `${container}:/ffmpeg`, path.join(bin, "ffmpeg"));
  } finally {
    docker("rm", container);
  }
};

const stageFfmpeg = async () => {
  if (process.platform === "linux") {
    await withRetries("FFmpeg", copyDockerFfmpeg);
    return;
  }
  for (const { url, sha256, files } of lookup(FFMPEG, "ffmpeg")) {
    extract(await download(url, sha256), files);
  }
};

const addToolLicenses = async () => {
  const build = execFileSync(path.join(bin, `ffmpeg${exe}`), ["-version"], { encoding: "utf8" });
  if (build.includes("--enable-nonfree")) throw new Error("This FFmpeg build can't be shared");
  const ffmpegVersion = /^ffmpeg version (\d+(?:\.\d+)+)/.exec(build)?.[1];
  if (!ffmpegVersion) throw new Error("No version in FFmpeg's output");
  const gpl = fs.readFileSync(await download(FFMPEG_LICENSE.url, FFMPEG_LICENSE.sha256), "utf8");
  const ytdlp = `https://raw.githubusercontent.com/yt-dlp/yt-dlp/${ytdlpTag}`;
  const [own, bundled] = await Promise.all(
    ["LICENSE", "THIRD_PARTY_LICENSES.txt"].map((name) => fetchFile(`${ytdlp}/${name}`)),
  );
  fs.mkdirSync(licenses, { recursive: true });
  fs.writeFileSync(
    path.join(licenses, "ffmpeg.txt"),
    `FFmpeg is licensed under the GNU General Public License, version 3 or later, which follows.

Source code: https://ffmpeg.org/releases/ffmpeg-${ffmpegVersion}.tar.xz
How this copy was built: ${lookup(FFMPEG_BUILDS, "ffmpeg", process.platform)}


${gpl}`,
  );
  fs.writeFileSync(path.join(licenses, "yt-dlp.txt"), `${own}\n\n${bundled}`);
};

const SERVER_SOURCES = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".nvmrc",
  "backend/package.json",
  "backend/assets",
  "frontend/package.json",
  "docs/package.json",
];

const sourceFiles = () =>
  execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...SERVER_SOURCES],
    { cwd: repo, encoding: "utf8" },
  )
    .split("\0")
    .filter((file) => file && fs.existsSync(path.join(repo, file)));

const pruneForeignPrebuilds = () => {
  for (const name of PREBUILD_PACKAGES) {
    const prebuilds = path.join(server, "node_modules", name, "prebuilds");
    if (!fs.existsSync(prebuilds)) continue;
    for (const entry of fs.readdirSync(prebuilds)) {
      if (entry.replace(/\.node$/, "") !== target)
        fs.rmSync(path.join(prebuilds, entry), { recursive: true });
    }
  }
};

const pruneUnusedModules = () => {
  const modules = path.join(server, "node_modules");
  for (const entry of UNUSED_AT_RUNTIME) {
    fs.rmSync(path.join(modules, entry), { recursive: true, force: true });
  }
  for (const entry of fs.readdirSync(modules, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && UNUSED_FILES.test(entry.name)) {
      fs.rmSync(path.join(entry.parentPath, entry.name));
    }
  }
};

const stageServer = () => {
  fs.rmSync(server, { recursive: true, force: true });
  fs.mkdirSync(bin, { recursive: true });
  for (const file of sourceFiles()) {
    fs.mkdirSync(path.dirname(path.join(server, file)), { recursive: true });
    fs.copyFileSync(path.join(repo, file), path.join(server, file));
  }
  fs.cpSync(path.join(repo, "backend", "dist"), path.join(server, "backend", "dist"), {
    recursive: true,
  });
  fs.cpSync(path.join(repo, "frontend", "dist"), path.join(server, "frontend", "dist"), {
    recursive: true,
  });
  run(
    "pnpm",
    [
      "install",
      "--frozen-lockfile",
      "--prod",
      "--ignore-scripts",
      "--config.node-linker=hoisted",
      "--filter",
      "aurral",
      "--filter",
      "aurral-backend",
    ],
    server,
  );
  pruneForeignPrebuilds();
  pruneUnusedModules();
  for (const file of ["pnpm-lock.yaml", "pnpm-workspace.yaml", ".nvmrc"]) {
    fs.rmSync(path.join(server, file));
  }
};

const BOOT_CHECK_PORT = 28751;
const BOOT_CHECK_TIMEOUT_MS = 120_000;

const toolPath = () => [bin, process.env.PATH].join(path.delimiter);

const bootServer = async (command: string, args: string[]) => {
  const dataDir = fs.mkdtempSync(path.join(cache, "boot-"));
  const child = spawn(command, args, {
    cwd: server,
    stdio: "inherit",
    env: {
      ...process.env,
      PATH: toolPath(),
      PORT: String(BOOT_CHECK_PORT),
      AURRAL_HOST: "127.0.0.1",
      AURRAL_DATA_DIR: dataDir,
      APP_VERSION: version,
      ELECTRON_RUN_AS_NODE: "1",
      // Keeps it away from the settings of an Aurral server on this computer.
      HOME: dataDir,
    },
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const deadline = Date.now() + BOOT_CHECK_TIMEOUT_MS;
  let ready = false;
  while (!ready && child.exitCode === null && Date.now() < deadline) {
    ready = await fetch(`http://127.0.0.1:${BOOT_CHECK_PORT}/api/health/live`)
      .then((response) => response.ok)
      .catch(() => false);
    if (!ready) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  child.kill();
  await exited;
  fs.rmSync(dataDir, { recursive: true, force: true });
  if (!ready) throw new Error("The staged server did not start");
};

const electronBinary = async () => {
  const root = path.join(desktop, "node_modules", "electron");
  await withRetries("Electron download", () =>
    run(process.execPath, [path.join(root, "install.js")]),
  );
  return path.join(root, "dist", fs.readFileSync(path.join(root, "path.txt"), "utf8").trim());
};

const verifyServer = async () => {
  const node = bundlesNode ? path.join(bin, "node") : await electronBinary();
  run(
    node,
    [
      "--input-type=module",
      "-e",
      "await import('sharp');await import('youtubei.js');const{default:Database}=await import('better-sqlite3');new Database(':memory:').close();(await import('bcrypt')).default.hashSync('x',4)",
    ],
    path.join(server, "backend"),
    { ELECTRON_RUN_AS_NODE: "1" },
  );
  run(path.join(bin, `yt-dlp${exe}`), ["--version"], server, { PATH: toolPath() });
  await bootServer(node, [
    "--max-semi-space-size=4",
    "--optimize-for-size",
    "backend/dist/server.mjs",
  ]);
};

// Desktop gets this from the system packages it depends on. A bare server has neither it nor fonts.
const addLibatomic = () => {
  const lib = path.join(server, "lib");
  fs.mkdirSync(lib);
  const linked = execFileSync("ldd", [path.join(bin, "node")], { encoding: "utf8" });
  const libatomic = /libatomic\.so\.1 => (\/\S+)/.exec(linked)?.[1];
  if (!libatomic) throw new Error("Install libatomic1 to pack the Linux server");
  fs.copyFileSync(libatomic, path.join(lib, "libatomic.so.1"));
  fs.copyFileSync(path.join(packaging, "libatomic.LICENSE"), path.join(lib, "libatomic.LICENSE"));
};

const addFonts = async () => {
  const fonts = path.join(server, "fonts");
  fs.mkdirSync(fonts);
  fs.copyFileSync(path.join(packaging, "fonts.conf"), path.join(fonts, "fonts.conf"));
  for (const { url, sha256, files } of FONTS) {
    const file = await download(url, sha256);
    if (files.length) extract(file, files, fonts);
    else fs.copyFileSync(file, path.join(fonts, path.basename(new URL(url).pathname)));
  }
  for (const [name, { url, sha256 }] of Object.entries(FONT_LICENSES)) {
    fs.copyFileSync(await download(url, sha256), path.join(licenses, name));
  }
};

const TAR_FLAGS: Record<string, string[]> = {
  linux: ["--owner=0", "--group=0", "--transform=s,^server,aurral,"],
  darwin: ["--uid=0", "--gid=0", "--no-xattrs", "--no-mac-metadata", "-s,^server,aurral,"],
};

const packServer = async (tarFlags: string[]) => {
  if (process.platform === "linux") addLibatomic();
  if (!bundlesNode) await stageNode();
  await addFonts();
  const command = path.join(server, "aurral");
  fs.copyFileSync(path.join(packaging, "aurral"), command);
  fs.copyFileSync(path.join(repo, "web", "install.sh"), path.join(server, "install.sh"));
  fs.writeFileSync(path.join(server, "VERSION"), `${version}\n`);
  await bootServer(command, ["serve"]);
  const release = path.join(desktop, "release");
  const name = `aurral-server-${target.replace("darwin", "mac")}.tar.gz`;
  run("tar", ["-czf", path.join(release, name), ...tarFlags, "-C", path.dirname(server), "server"]);
  fs.writeFileSync(
    path.join(release, `${name}.sha256`),
    `${sha256Of(path.join(release, name))}  ${name}\n`,
  );
};

const stableTags = () =>
  execFileSync(
    "git",
    ["ls-remote", "--tags", "--refs", "https://github.com/lklynet/aurral.git", "v*"],
    { encoding: "utf8" },
  )
    .split("\n")
    .map((line) => line.split("refs/tags/")[1] ?? "");

const appVersion =
  nightly && nightly.major === undefined
    ? nightlyAppVersion(nightly.run, await withRetries("Reading tags", stableTags))
    : version;

const frontendEnv = {
  VITE_APP_VERSION: version,
  VITE_RELEASE_CHANNEL: nightly ? "nightly" : "stable",
};

fs.rmSync(path.join(repo, "frontend", "dist-hosted"), { recursive: true, force: true });
run("pnpm", ["run", "build"], desktop, frontendEnv);
run("pnpm", ["--filter", "aurral-frontend", "run", "build"], repo, frontendEnv);
run("pnpm", ["run", "build:backend"], repo);
stageServer();
if (bundlesNode) await stageNode();
await stageYtdlp();
await stageFfmpeg();
await addToolLicenses();
await verifyServer();
await withRetries("Packaging", () =>
  run(
    "pnpm",
    [
      "exec",
      "electron-builder",
      "--config",
      "electron-builder.json",
      "--publish",
      publish,
      `-c.extraMetadata.version=${appVersion}`,
      `-c.extraMetadata.aurralVersion=${version}`,
      ...(nightly ? ["-c.publish.channel=nightly"] : []),
      ...(signAdHoc ? ["-c.mac.identity=-", "-c.extraMetadata.aurralMacSelfReplace=true"] : []),
      ...(signingEnv.CSC_LINK ? ["-c.forceCodeSigning=true"] : []),
      // A per-user Windows install goes in a folder named after the package, not the product.
      ...(isWindows ? ["-c.extraMetadata.name=Aurral"] : []),
    ],
    desktop,
    signingEnv,
  ),
);
const tarFlags = TAR_FLAGS[process.platform];
if (tarFlags) await packServer(tarFlags);
