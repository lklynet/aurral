import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TERMUX = "https://packages.termux.dev/apt/termux-main";
const TERMUX_PREFIX = "data/data/com.termux/files/usr";
const TERMUX_PACKAGES = ["nodejs", "python", "ca-certificates", "libopus", "libmp3lame"];
const FFMPEG = {
  url: "https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz",
  sha256: "1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433",
};
const ANDROID_API = 29;

const UNUSED_PYTHON = [
  "config-*",
  "ensurepip",
  "idlelib",
  "pydoc_data",
  "site-packages",
  "test",
  "tkinter",
  "turtledemo",
];
const UNUSED_MODULES = [
  "better-sqlite3/binding.gyp",
  "better-sqlite3/deps",
  "better-sqlite3/prebuilds",
  "better-sqlite3/src",
  "bcrypt/prebuilds",
  "node-addon-api",
  "youtubei.js/bundle",
];
const UNUSED_FILES = /\.(?:map|d\.[cm]?ts)$/;

const repo = path.resolve(import.meta.dirname, "..", "..");
const android = path.join(repo, "android");
const build = path.join(android, "stage");
const cache = path.join(build, "downloads");
const termux = path.join(build, "termux");
const usr = path.join(termux, TERMUX_PREFIX);
const native = path.join(build, "native");
const runtime = path.join(build, "runtime");
const generated = path.join(build, "generated");
const programs = path.join(generated, "jniLibs", "arm64-v8a");
const assets = path.join(generated, "assets");
const version = process.env.AURRAL_VERSION ?? "0.0.0-dev";

const sdk = process.env.ANDROID_HOME ?? path.join(os.homedir(), "Android", "Sdk");
const ndkRoot = path.join(sdk, "ndk");
const ndk = path.join(ndkRoot, fs.readdirSync(ndkRoot).sort().at(-1) ?? "");
const toolchain = path.join(ndk, "toolchains", "llvm", "prebuilt", "linux-x86_64", "bin");
const tool = (name: string) => path.join(toolchain, name);
const clang = tool(`aarch64-linux-android${ANDROID_API}-clang`);

const jar = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin", "jar") : "jar";

const run = (command: string, args: string[], cwd = repo, env: NodeJS.ProcessEnv = {}) =>
  execFileSync(command, args, { cwd, stdio: "inherit", env: { ...process.env, ...env } });

const output = (command: string, args: string[]) =>
  execFileSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

const empty = (dir: string) => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

const fetchFile = async (url: string) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
  return Buffer.from(await response.arrayBuffer());
};

const sha256Of = (content: Buffer) => createHash("sha256").update(content).digest("hex");

const download = async (url: string, sha256: string) => {
  const file = path.join(cache, `${sha256.slice(0, 16)}-${path.basename(url)}`);
  if (fs.existsSync(file) && sha256Of(fs.readFileSync(file)) === sha256) return file;
  const content = await fetchFile(url);
  if (sha256Of(content) !== sha256) throw new Error(`Checksum mismatch for ${url}`);
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};

type Package = { file: string; sha256: string; depends: string[] };

const readIndex = async () => {
  const text = (await fetchFile(`${TERMUX}/dists/stable/main/binary-aarch64/Packages`)).toString();
  const packages = new Map<string, Package>();
  for (const block of text.split("\n\n")) {
    const field = (name: string) => new RegExp(`^${name}: (.*)$`, "m").exec(block)?.[1] ?? "";
    packages.set(field("Package"), {
      file: field("Filename"),
      sha256: field("SHA256"),
      depends: field("Depends")
        .split(",")
        .map(
          (entry) =>
            entry
              .replace(/\(.*?\)/g, "")
              .split("|")[0]
              ?.trim() ?? "",
        )
        .filter(Boolean),
    });
  }
  return packages;
};

// Android has no builds from nodejs.org or python.org that run as programs, so
// Node, Python and the audio encoders come from Termux.
const stageTermux = async () => {
  const index = await readIndex();
  const wanted = new Set(TERMUX_PACKAGES);
  for (const name of wanted) for (const dep of index.get(name)?.depends ?? []) wanted.add(dep);
  empty(termux);
  const archives = await Promise.all(
    [...wanted].map((name) => {
      const entry = index.get(name);
      if (!entry) throw new Error(`Termux has no package named ${name}`);
      return download(`${TERMUX}/${entry.file}`, entry.sha256);
    }),
  );
  for (const archive of archives) run("dpkg-deb", ["-x", archive, termux]);
};

const buildFfmpeg = async () => {
  const output = path.join(native, "ffmpeg");
  if (fs.existsSync(output)) return;
  const source = empty(path.join(build, "ffmpeg"));
  run("tar", [
    "-xf",
    await download(FFMPEG.url, FFMPEG.sha256),
    "-C",
    source,
    "--strip-components=1",
  ]);
  const pkgConfig = path.join(source, "pkg-config.sh");
  fs.writeFileSync(
    pkgConfig,
    `#!/bin/sh\ncase "$*" in *--cflags*opus*) echo -I${usr}/include/opus ;; *--libs*opus*) echo -lopus ;; *opus*|*--version*) ;; *) exit 1 ;; esac\n`,
    { mode: 0o755 },
  );
  run(
    "./configure",
    [
      "--enable-cross-compile",
      "--target-os=android",
      "--arch=aarch64",
      `--cc=${clang}`,
      `--cxx=${clang}++`,
      ...["nm", "ar", "ranlib", "strip"].map((name) => `--${name}=${tool(`llvm-${name}`)}`),
      `--pkg-config=${pkgConfig}`,
      `--extra-cflags=-I${usr}/include`,
      `--extra-ldflags=-L${usr}/lib -Wl,-rpath-link=${usr}/lib`,
      "--enable-pic",
      "--disable-autodetect",
      "--disable-doc",
      "--disable-debug",
      "--disable-network",
      "--disable-avdevice",
      "--disable-ffplay",
      "--disable-ffprobe",
      "--enable-libopus",
      "--enable-libmp3lame",
    ],
    source,
  );
  run("make", ["-s", "-j", String(Math.min(8, os.availableParallelism())), "ffmpeg"], source);
  fs.mkdirSync(native, { recursive: true });
  fs.copyFileSync(path.join(source, "ffmpeg"), output);
};

const buildModules = () => {
  const outputs = ["better_sqlite3.node", "bcrypt_lib.node"];
  if (outputs.every((name) => fs.existsSync(path.join(native, name)))) return;
  const modules = path.join(repo, "backend", "node_modules");
  const packageDir = (name: string) => fs.realpathSync(path.join(modules, name));
  const napi = (name: string) => path.join(packageDir(name), "..", "node-addon-api");
  const sqlite = packageDir("better-sqlite3");
  const bcrypt = packageDir("bcrypt");
  const defines = fs
    .readFileSync(path.join(sqlite, "deps", "defines.gypi"), "utf8")
    .matchAll(/'((?:HAVE|SQLITE)_[^']+)'/g);
  const shared = ["-O3", "-DNDEBUG", "-fPIC", "-fvisibility=hidden", `-I${usr}/include/node`];
  const link = ["-shared", "-static-libstdc++", "-Wl,-z,max-page-size=16384", "-s"];
  fs.mkdirSync(native, { recursive: true });

  const sqliteObject = path.join(native, "sqlite3.o");
  const sqliteSource = path.join(sqlite, "deps", "sqlite3");
  run(clang, [
    ...shared,
    "-std=c99",
    "-w",
    ...[...defines].map(([, define]) => `-D${define}`),
    "-c",
    path.join(sqliteSource, "sqlite3.c"),
    "-o",
    sqliteObject,
  ]);
  run(`${clang}++`, [
    ...shared,
    ...link,
    "-std=c++20",
    "-DNAPI_VERSION=10",
    "-DNAPI_DISABLE_CPP_EXCEPTIONS",
    "-DNODE_API_SWALLOW_UNTHROWABLE_EXCEPTIONS",
    `-I${napi("better-sqlite3")}`,
    `-I${sqliteSource}`,
    path.join(sqlite, "src", "better_sqlite3.cpp"),
    sqliteObject,
    "-o",
    path.join(native, "better_sqlite3.node"),
  ]);
  run(`${clang}++`, [
    ...shared,
    ...link,
    "-std=c++20",
    "-fexceptions",
    "-DNAPI_CPP_EXCEPTIONS",
    "-D_GNU_SOURCE",
    `-I${napi("bcrypt")}`,
    ...["blowfish.cc", "bcrypt.cc", "bcrypt_node.cc"].map((file) => path.join(bcrypt, "src", file)),
    "-o",
    path.join(native, "bcrypt_lib.node"),
  ]);
};

const stageYtdlp = async () => {
  const dockerfile = fs.readFileSync(path.join(repo, "Dockerfile"), "utf8");
  const pinned = /--checksum=sha256:([0-9a-f]{64}) \\\n\s*(https:\S+\/yt-dlp) /.exec(dockerfile);
  if (!pinned?.[1] || !pinned[2]) throw new Error("No yt-dlp version in the Dockerfile");
  const launcher = path.join(native, "ytdlp");
  run(clang, ["-O2", "-s", path.join(android, "native", "ytdlp.c"), "-o", launcher]);
  fs.writeFileSync(
    path.join(programs, "libytdlp.so"),
    Buffer.concat([
      fs.readFileSync(launcher),
      fs.readFileSync(await download(pinned[2], pinned[1])),
    ]),
  );
};

const filesIn = (dir: string) =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));

const neededBy = (file: string) =>
  [...output(tool("llvm-readelf"), ["-d", file]).matchAll(/\(NEEDED\).*\[(.+)\]/g)].map(
    ([, name]) => name ?? "",
  );

const stageLibraries = (roots: string[]) => {
  const lib = path.join(runtime, "lib");
  const staged = new Set<string>();
  const queue = [...roots];
  for (const file of queue) {
    for (const name of neededBy(file)) {
      const source = path.join(usr, "lib", name);
      if (staged.has(name) || !fs.existsSync(source)) continue;
      staged.add(name);
      fs.copyFileSync(source, path.join(lib, name));
      queue.push(source);
    }
  }
};

const stagePrograms = async () => {
  empty(programs);
  const python = fs.realpathSync(path.join(usr, "bin", "python3"));
  const pythonLib = path.basename(python);
  fs.copyFileSync(path.join(usr, "bin", "node"), path.join(programs, "libnode.so"));
  fs.copyFileSync(python, path.join(programs, "libpython.so"));
  fs.copyFileSync(path.join(native, "ffmpeg"), path.join(programs, "libffmpeg.so"));
  await stageYtdlp();

  fs.mkdirSync(path.join(runtime, "lib"), { recursive: true });
  const stdlib = path.join(runtime, "lib", pythonLib);
  const unused = UNUSED_PYTHON.map((name) => path.join(usr, "lib", pythonLib, name));
  fs.cpSync(path.join(usr, "lib", pythonLib), stdlib, {
    recursive: true,
    filter: (source) =>
      path.basename(source) !== "__pycache__" &&
      !unused.some((pattern) => path.matchesGlob(source, pattern)),
  });
  stageLibraries([
    ...["libnode.so", "libpython.so", "libffmpeg.so"].map((name) => path.join(programs, name)),
    ...filesIn(path.join(stdlib, "lib-dynload")),
  ]);
  fs.mkdirSync(path.join(runtime, "etc"));
  fs.copyFileSync(path.join(usr, "etc", "tls", "cert.pem"), path.join(runtime, "etc", "cert.pem"));
  fs.writeFileSync(path.join(runtime, "etc", "openssl.cnf"), "");
};

const pruneModules = (modules: string) => {
  // Nothing loads the workspace's own packages by name, and zips would store them twice.
  for (const name of [".bin", "aurral-backend", "aurral-docs", "aurral-frontend"]) {
    fs.rmSync(path.join(modules, name), { recursive: true, force: true });
  }
  for (const file of filesIn(modules)) if (UNUSED_FILES.test(file)) fs.rmSync(file);
};

const stageServer = () => {
  const server = path.join(runtime, "server");
  const manifests = [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ".nvmrc",
    "backend/package.json",
    "frontend/package.json",
    "docs/package.json",
  ];
  for (const file of manifests) {
    fs.mkdirSync(path.dirname(path.join(server, file)), { recursive: true });
    fs.copyFileSync(path.join(repo, file), path.join(server, file));
  }
  for (const dir of ["backend/dist", "backend/assets", "frontend/dist"]) {
    fs.cpSync(path.join(repo, dir), path.join(server, dir), { recursive: true });
  }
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
  const modules = path.join(server, "node_modules");
  for (const [name, file] of [
    ["better-sqlite3", "better_sqlite3.node"],
    ["bcrypt", "bcrypt_lib.node"],
  ] as const) {
    const release = path.join(modules, name, "build", "Release");
    fs.mkdirSync(release, { recursive: true });
    fs.copyFileSync(path.join(native, file), path.join(release, file));
  }
  // sharp has no Android build. Its loader falls back to this WebAssembly one.
  for (const entry of fs.readdirSync(path.join(modules, "@img"))) {
    if (entry.startsWith("sharp-"))
      fs.rmSync(path.join(modules, "@img", entry), { recursive: true });
  }
  const manifest = fs.readFileSync(path.join(modules, "sharp", "package.json"), "utf8");
  const sharp = /"version": "([^"]+)"/.exec(manifest)?.[1];
  if (!sharp) throw new Error("No sharp version");
  const wasm = empty(path.join(build, "sharp-wasm"));
  fs.writeFileSync(path.join(wasm, "package.json"), '{"private":true}');
  run(
    "npm",
    [
      "install",
      "--force",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--install-links",
      `@img/sharp-wasm32@${sharp}`,
    ],
    wasm,
  );
  fs.cpSync(path.join(wasm, "node_modules"), modules, { recursive: true });

  for (const entry of UNUSED_MODULES) {
    fs.rmSync(path.join(modules, entry), { recursive: true, force: true });
  }
  pruneModules(modules);
  for (const file of ["pnpm-lock.yaml", "pnpm-workspace.yaml", ".nvmrc"]) {
    fs.rmSync(path.join(server, file));
  }
};

const stageAssets = () => {
  empty(assets);
  fs.cpSync(path.join(repo, "frontend", "dist-hosted"), path.join(assets, "web"), {
    recursive: true,
  });
  run(jar, [
    "--create",
    "--no-manifest",
    "--file",
    path.join(assets, "runtime.zip"),
    "-C",
    runtime,
    ".",
  ]);
};

const frontendEnv = { VITE_APP_VERSION: version, VITE_RELEASE_CHANNEL: "stable" };

run("pnpm", ["--filter", "aurral-frontend", "run", "build"], repo, frontendEnv);
run("pnpm", ["--filter", "aurral-frontend", "run", "build:hosted"], repo, frontendEnv);
run("pnpm", ["run", "build:backend"]);
await stageTermux();
await buildFfmpeg();
buildModules();
empty(runtime);
await stagePrograms();
stageServer();
stageAssets();
// Gradle updates an APK in place and leaves the old files' space in it.
fs.rmSync(path.join(android, "build/outputs/apk"), { recursive: true, force: true });
const type = process.env.ANDROID_KEYSTORE ? "release" : "debug";
run("./gradlew", [`assemble${type === "release" ? "Release" : "Debug"}`, "--quiet"], android, {
  ANDROID_HOME: sdk,
});
fs.copyFileSync(
  path.join(android, `build/outputs/apk/${type}/aurral-android-${type}.apk`),
  path.join(empty(path.join(android, "release")), `Aurral-${version}-android-arm64.apk`),
);
