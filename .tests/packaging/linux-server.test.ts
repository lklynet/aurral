import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "vite-plus/test";

const repo = path.resolve(import.meta.dirname, "../..");
const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const makeTemp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aurral-linux-server-"));
  scratch.push(dir);
  return dir;
};

const writeScript = (file: string, body: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${body}`, { mode: 0o755 });
};

describe.skipIf(process.platform !== "linux")("Linux server", () => {
  describe("install.sh", () => {
    const setup = () => {
      const dir = makeTemp();
      const home = path.join(dir, "home");
      fs.mkdirSync(home);
      const release = (version: string, { command = "exit 0", damaged = false } = {}) => {
        const folder = path.join(dir, "releases", "download", `v${version}`);
        const app = path.join(dir, "build", "aurral");
        writeScript(path.join(app, "aurral"), command);
        fs.writeFileSync(path.join(app, "VERSION"), version);
        fs.mkdirSync(folder, { recursive: true });
        const name = `aurral-server-linux-${process.arch}.tar.gz`;
        const archive = path.join(folder, name);
        execFileSync("tar", ["-czf", archive, "-C", path.dirname(app), "aurral"]);
        const sum = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
        fs.writeFileSync(`${archive}.sha256`, `${sum}  ${name}\n`);
        if (damaged) fs.appendFileSync(archive, "x");
      };
      const install = (version: string, bin = "") =>
        spawnSync("sh", [path.join(repo, "web/install.sh")], {
          encoding: "utf8",
          env: {
            HOME: home,
            PATH: `${bin}:/usr/bin:/bin`,
            AURRAL_VERSION: version,
            AURRAL_RELEASES_URL: `file://${dir}/releases`,
          },
        });
      const installed = () =>
        fs.readFileSync(
          path.join(path.dirname(fs.realpathSync(path.join(home, ".local/bin/aurral"))), "VERSION"),
          "utf8",
        );
      const versions = () => fs.readdirSync(path.join(home, ".aurral/versions")).sort();
      return { dir, home, release, install, installed, versions };
    };

    test("installs, then updates and keeps the data and the version that may still be running", () => {
      const { home, release, install, installed, versions } = setup();
      for (const version of ["3.6.0", "3.7.0", "3.8.0"]) release(version);

      const first = install("3.6.0");
      assert.equal(first.status, 0, first.stderr);
      assert.equal(installed(), "3.6.0");
      const data = path.join(home, ".aurral/data/aurral.db");
      fs.mkdirSync(path.dirname(data));
      fs.writeFileSync(data, "music");

      assert.equal(install("v3.7.0").status, 0);
      assert.equal(install("3.8.0").status, 0);
      assert.equal(install("3.8.0").status, 0);
      assert.equal(installed(), "3.8.0");
      assert.deepEqual(versions(), ["3.7.0", "3.8.0"]);
      assert.equal(fs.readFileSync(data, "utf8"), "music");
    });

    test.each([
      ["is damaged", { damaged: true }, /download is damaged/],
      ["can't run here", { command: "exit 127" }, /can't run on this system/],
    ])("keeps the installed version when a new one %s", (_name, broken, message) => {
      const { release, install, installed, versions } = setup();
      release("3.6.0");
      release("3.7.0", broken);
      install("3.6.0");

      const update = install("3.7.0");
      assert.equal(update.status, 1);
      assert.match(update.stderr, message);
      assert.equal(installed(), "3.6.0");
      assert.deepEqual(versions(), ["3.6.0"]);
    });

    test("leaves another aurral command alone, such as Aurral Desktop's", () => {
      const { dir, home, release, install } = setup();
      release("3.6.0");
      writeScript(path.join(dir, "bin/aurral"), "exit 0");

      const result = install("3.6.0", path.join(dir, "bin"));
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Another aurral command is already at/);
      assert.deepEqual(fs.readdirSync(home), []);
    });
  });

  describe("aurral serve", () => {
    // Stands in for Node. `server` runs in place of the server, with $n as the number of this start.
    const setup = (server: string) => {
      const root = makeTemp();
      fs.copyFileSync(path.join(repo, "packaging/linux/aurral"), path.join(root, "aurral"));
      fs.writeFileSync(path.join(root, "VERSION"), "3.6.0\n");
      writeScript(
        path.join(root, "bin/node"),
        `case "$1" in -e) exit ;; esac
echo "$PORT|$AURRAL_HOST|$AURRAL_DATA_DIR|$APP_VERSION" >> "${root}/starts"
n=$(wc -l < "${root}/starts")
${server}`,
      );
      const starts = () => {
        const file = path.join(root, "starts");
        return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
      };
      const env = { HOME: "/home/lee", PATH: "/usr/bin:/bin" };
      return { root, starts, command: path.join(root, "aurral"), env };
    };

    test("starts again after a restore stops the server, and passes on a crash", () => {
      const { command, env, starts } = setup('[ "$n" -lt 2 ] || exit 7');
      const result = spawnSync(command, ["serve"], { env });
      assert.equal(result.status, 7);
      assert.deepEqual(
        starts(),
        Array.from({ length: 2 }, () => "3001||/home/lee/.aurral/data|3.6.0"),
      );
    });

    test("options win over the environment", () => {
      const { command, env, starts } = setup("exit 1");
      spawnSync(
        command,
        ["serve", "--port", "4000", "--host", "127.0.0.1", "--data-dir", "/data"],
        {
          env: { ...env, PORT: "5000" },
        },
      );
      assert.deepEqual(starts(), ["4000|127.0.0.1|/data|3.6.0"]);
    });

    test("stopping it waits for the server to finish, and doesn't start it again", async () => {
      const { root, command, env, starts } = setup(
        `trap 'sleep 0.2; echo done > "\${0%/bin/node}/stopped"; exit 0' TERM
echo ready
while :; do sleep 0.05; done`,
      );
      const child = spawn(command, ["serve"], { env, stdio: ["ignore", "pipe", "inherit"] });
      const exited = new Promise((resolve) => child.once("exit", resolve));
      await new Promise((resolve) => child.stdout.once("data", resolve));
      child.kill("SIGTERM");
      assert.equal(await exited, 0);
      assert.ok(fs.existsSync(path.join(root, "stopped")));
      assert.equal(starts().length, 1);
    });

    test("explains itself instead of starting on a wrong option", () => {
      const { command, env, starts } = setup("exit 0");
      const result = spawnSync(command, ["serve", "--prot", "4000"], { env, encoding: "utf8" });
      assert.equal(result.status, 2);
      assert.match(result.stderr, /unknown option: --prot/);
      assert.deepEqual(starts(), []);
    });
  });
});
