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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aurral-server-"));
  scratch.push(dir);
  return dir;
};

const writeScript = (file: string, body: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${body}`, { mode: 0o755 });
};

describe.skipIf(process.platform !== "linux")("server without Docker", () => {
  describe("install.sh", () => {
    const setup = (platform = `linux-${process.arch}`) => {
      const dir = makeTemp();
      const home = path.join(dir, "home");
      fs.mkdirSync(home);
      const release = (version: string, { command = "exit 0", damaged = false } = {}) => {
        const folder = path.join(dir, "releases", "download", `v${version}`);
        const app = path.join(dir, "build", "aurral");
        writeScript(path.join(app, "aurral"), command);
        fs.writeFileSync(path.join(app, "VERSION"), version);
        fs.mkdirSync(folder, { recursive: true });
        const name = `aurral-server-${platform}.tar.gz`;
        const archive = path.join(folder, name);
        execFileSync("tar", ["-czf", archive, "-C", path.dirname(app), "aurral"]);
        const sum = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
        fs.writeFileSync(`${archive}.sha256`, `${sum}  ${name}\n`);
        if (damaged) fs.appendFileSync(archive, "x");
      };
      const install = (version: string, bin = "", shell = "") =>
        spawnSync("sh", [path.join(repo, "web/install.sh")], {
          encoding: "utf8",
          env: {
            HOME: home,
            PATH: `${bin}:/usr/bin:/bin`,
            AURRAL_VERSION: version,
            AURRAL_RELEASES_URL: `file://${dir}/releases`,
            SHELL: shell,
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

    test("skips an update when the installed nightly is newer than the newest stable version", () => {
      const { release, install, installed } = setup();
      release("3.7.0-nightly.20270101.9");
      install("3.7.0-nightly.20270101.9");
      // file:// has no redirect to follow, so "latest" stands in for the newest version.
      const curl = (version: string) => {
        const bin = makeTemp();
        writeScript(
          path.join(bin, "curl"),
          `case "$*" in *url_effective*) printf 'https://example.com/tag/v${version}' ;; *) exec /usr/bin/curl "$@" ;; esac`,
        );
        return bin;
      };

      const older = install("", curl("3.6.9"));
      assert.equal(older.status, 0);
      assert.match(older.stdout, /is newer than the newest stable version, 3\.6\.9/);
      assert.equal(installed(), "3.7.0-nightly.20270101.9");

      release("3.7.0");
      assert.equal(install("", curl("3.7.0")).status, 0);
      assert.equal(installed(), "3.7.0");
    });

    describe("with Aurral in the background", () => {
      const running = (dataFolder = "data") => {
        const kit = setup();
        const { home, release, install } = kit;
        const data = path.join(home, ".aurral", dataFolder);
        const db = path.join(data, "aurral.db");
        const backups = path.join(data, "backups");
        const write = (file: string, body: string) => {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, body);
        };
        const up = `[ "$1" != up ] || echo "$(cat "$(dirname "$(readlink -f "$0")")/VERSION")" >> "${home}/ups"`;
        release("3.6.0", { command: up });
        install("3.6.0");
        write(path.join(home, ".config/systemd/user/aurral.service"), "");
        write(path.join(home, ".aurral/aurral.env"), `AURRAL_DATA_DIR=${data}\n`);
        write(db, "music");
        write(path.join(backups, "before-upgrade-3.db"), "last year");
        fs.utimesSync(path.join(backups, "before-upgrade-3.db"), 1, 1);
        const ups = () => fs.readFileSync(path.join(home, "ups"), "utf8").trim().split("\n");
        return { ...kit, up, db, backups, ups };
      };

      test("an update restarts it, and installing the same version again doesn't", () => {
        const { release, install, installed, ups, up } = running();
        release("3.7.0", { command: up });
        assert.equal(install("3.7.0").status, 0);
        assert.equal(install("3.7.0").status, 0);
        assert.equal(installed(), "3.7.0");
        assert.deepEqual(ups(), ["3.7.0"]);
      });

      test("an update that doesn't start puts the last version and its database back", () => {
        const { release, install, installed, versions, ups, up, db, backups } = running("my data");
        release("3.7.0", {
          command: `${up}
[ "$1" = up ] || exit 0
cp "${db}" "${backups}/before-upgrade-4.db"
echo upgraded > "${db}"
echo upgraded > "${db}-wal"
exit 1`,
        });

        const update = install("3.7.0");
        assert.equal(update.status, 1);
        assert.match(update.stderr, /3\.7\.0 didn't start, so Aurral 3\.6\.0 is running again/);
        assert.equal(installed(), "3.6.0");
        assert.deepEqual(versions(), ["3.6.0"]);
        assert.deepEqual(ups(), ["3.7.0", "3.6.0"]);
        assert.equal(fs.readFileSync(db, "utf8"), "music");
        assert.equal(fs.existsSync(`${db}-wal`), false);
        assert.equal(fs.readFileSync(`${db}.failed-update`, "utf8"), "upgraded\n");
      });

      test("an older copy never replaces a database the update didn't change", () => {
        const { release, install, installed, db } = running();
        release("3.7.0", { command: '[ "$1" != up ]' });
        assert.equal(install("3.7.0").status, 1);
        assert.equal(installed(), "3.6.0");
        assert.equal(fs.readFileSync(db, "utf8"), "music");
      });
    });

    test("on a Mac, gets the Mac server and restarts the one launchd runs", () => {
      const { home, release, install, installed } = setup("mac-arm64");
      const bin = makeTemp();
      writeScript(path.join(bin, "uname"), "echo Darwin arm64");
      writeScript(path.join(bin, "mv"), '[ "$1" != -T ] && exec /bin/mv "$@"');
      release("3.6.0");
      const first = install("3.6.0", bin, "/bin/zsh");
      assert.equal(first.status, 0, first.stderr);
      assert.match(first.stdout, /start it when you log in[^]*\.zshrc/);

      const agents = path.join(home, "Library/LaunchAgents");
      fs.mkdirSync(agents, { recursive: true });
      fs.writeFileSync(path.join(agents, "org.aurral.server.plist"), "");
      release("3.7.0", { command: `[ "$1" != up ] || touch "${home}/up"` });
      assert.equal(install("3.7.0", bin).status, 0);
      assert.equal(installed(), "3.7.0");
      assert.ok(fs.existsSync(path.join(home, "up")));
      assert.equal(fs.existsSync(path.join(home, ".aurral/.current")), false);
    });

    test("npx aurral installs its own version once, then runs its commands", () => {
      const { dir, home, release } = setup();
      release("3.6.0", { command: 'echo "ran $*"; [ "$1" != fail ] || exit 7' });
      const starter = path.join(dir, "node_modules/aurral");
      fs.cpSync(path.join(repo, "packaging/npm"), starter, { recursive: true });
      fs.copyFileSync(path.join(repo, "web/install.sh"), path.join(starter, "install.sh"));
      const manifest = path.join(starter, "package.json");
      const json = fs.readFileSync(manifest, "utf8");
      fs.writeFileSync(manifest, json.replace('"0.0.0"', '"3.6.0"'));
      // `npm install -g` can put this link beside the system's own commands, such as in /usr/bin.
      const bin = path.join(dir, "node_modules/.bin");
      fs.mkdirSync(bin);
      execFileSync("sh", ["-c", 'ln -s /usr/bin/* "$1"', "sh", bin]);
      fs.symlinkSync("../aurral/aurral.js", path.join(bin, "aurral"));
      const npx = (args: string[] = [], env = {}) =>
        spawnSync(process.execPath, [path.join(bin, "aurral"), ...args], {
          encoding: "utf8",
          env: {
            HOME: home,
            PATH: bin,
            ...env,
            AURRAL_RELEASES_URL: `file://${dir}/releases`,
          },
        });

      assert.match(npx(["uninstall"]).stderr, /isn't installed/);
      const first = npx();
      assert.equal(first.status, 0, first.stderr);
      assert.match(first.stdout, /Downloading Aurral 3\.6\.0[^]*is installed\.\nran serve\n$/);
      const second = npx(["up", "--port", "4000"]);
      assert.equal(second.stdout, "ran up --port 4000\n");
      assert.equal(npx(["fail"]).status, 7);

      release("3.7.0-nightly.20270101.9", { command: 'echo "$AURRAL_COMMAND $*"' });
      const nightly = npx(["up"], { AURRAL_VERSION: "3.7.0-nightly.20270101.9" });
      assert.match(nightly.stdout, /Downloading Aurral 3\.7\.0-nightly[^]*\nnpx aurral up\n$/);
    });

    test.each([
      ["/bin/bash", ">> ~/.bashrc"],
      ["/usr/bin/zsh", ">> ~/.zshrc"],
      ["/usr/bin/fish", "  fish_add_path ~/.local/bin"],
      ["", "add HOME/.local/bin to your PATH."],
    ])("says how to make the command work in %s", (shell, fix) => {
      const { home, release, install } = setup();
      release("3.6.0");
      const result = install("3.6.0", "", shell);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.includes(fix.replace("HOME", home)), result.stdout);
    });

    test("leaves another aurral command alone, such as Aurral Desktop's", () => {
      const { dir, home, release, install } = setup();
      release("3.6.0");
      writeScript(path.join(dir, "bin/aurral"), "exit 0");

      const result = install("3.6.0", path.join(dir, "bin"));
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Another aurral command is already at/);
      assert.deepEqual(fs.readdirSync(home), []);

      // Updates still work when one is added later, such as with `npm install -g aurral`.
      install("3.6.0");
      assert.equal(install("3.6.0", path.join(dir, "bin")).status, 0);
    });
  });

  describe("aurral serve", () => {
    // Stands in for Node. `server` runs in place of the server, with $n as the number of this start.
    const setup = (server: string) => {
      const root = makeTemp();
      fs.copyFileSync(path.join(repo, "packaging/server/aurral"), path.join(root, "aurral"));
      fs.writeFileSync(path.join(root, "VERSION"), "3.6.0\n");
      writeScript(
        path.join(root, "bin/node"),
        `case "$1" in -e) exit ;; -p) echo secret; exit ;; esac
echo "$PORT|$AURRAL_HOST|$AURRAL_DATA_DIR|$APP_VERSION" >> "${root}/starts"
n=$(wc -l < "${root}/starts")
${server}`,
      );
      const starts = () => {
        const file = path.join(root, "starts");
        return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
      };
      const env = { HOME: path.join(root, "home"), PATH: "/usr/bin:/bin" };
      return { root, starts, command: path.join(root, "aurral"), env };
    };

    test("starts again after a restore stops the server, and passes on a crash", () => {
      const { command, env, starts } = setup('[ "$n" -lt 2 ] || exit 7');
      const result = spawnSync(command, ["serve"], { env });
      assert.equal(result.status, 7);
      assert.deepEqual(
        starts(),
        Array.from({ length: 2 }, () => `3001||${env.HOME}/.aurral/data|3.6.0`),
      );
    });

    test("options win over the environment", () => {
      const { command, env, starts } = setup("exit 1");
      spawnSync(
        command,
        ["serve", "--port", "4000", "--host", "127.0.0.1", "--data-dir", `${env.HOME}/data`],
        {
          env: { ...env, PORT: "5000" },
        },
      );
      assert.deepEqual(starts(), [`4000|127.0.0.1|${env.HOME}/data|3.6.0`]);
    });

    test("only a new server gets a setup link, which stays the same until setup is done", () => {
      const { command, env } = setup("exit 1");
      const data = path.join(env.HOME, ".aurral/data");
      const link = path.join(data, "setup-token");
      spawnSync(command, ["serve"], { env });
      assert.equal(fs.readFileSync(link, "utf8"), "secret\n");
      assert.equal(fs.statSync(link).mode & 0o777, 0o600);
      fs.writeFileSync(link, "kept");
      spawnSync(command, ["serve"], { env });
      assert.equal(fs.readFileSync(link, "utf8"), "kept");

      fs.writeFileSync(path.join(data, "aurral.db"), "");
      fs.rmSync(link);
      spawnSync(command, ["serve"], { env });
      assert.equal(fs.existsSync(link), false);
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

    test("uses the settings that aurral up saved, unless an option or the environment wins", () => {
      const { root, command, env, starts } = setup("exit 1");
      const home = path.join(root, "home");
      fs.mkdirSync(path.join(home, ".aurral"), { recursive: true });
      fs.writeFileSync(
        path.join(home, ".aurral/aurral.env"),
        `# mine\nPORT=4000\nAURRAL_HOST=127.0.0.1\nAURRAL_DATA_DIR=${home}/my $HOME data`,
      );
      spawnSync(command, ["serve", "--port", "5000"], {
        env: { ...env, HOME: home, AURRAL_HOST: "" },
      });
      assert.deepEqual(starts(), [`5000||${home}/my $HOME data|3.6.0`]);
    });
  });

  // These stand-ins keep the tests away from the real systemd of whoever runs them.
  describe("aurral up", () => {
    const setup = ({ answers = true, linger = true } = {}) => {
      const root = makeTemp();
      const home = path.join(root, "home");
      const bin = path.join(root, "stand-ins");
      fs.mkdirSync(home);
      fs.copyFileSync(path.join(repo, "packaging/server/aurral"), path.join(root, "aurral"));
      fs.writeFileSync(path.join(root, "VERSION"), "3.6.0\n");
      writeScript(
        path.join(root, "bin/node"),
        `case "$2" in *fetch*) ${answers ? "exit 0" : "exit 1"} ;; *createServer*) echo "$3" >> "${root}/checked"; [ "$3" != 80 ] ;; esac`,
      );
      writeScript(
        path.join(bin, "systemctl"),
        `echo "$*" >> "${root}/calls"
case "$*" in *is-active*) [ -f "${root}/active" ] ;; esac`,
      );
      writeScript(path.join(bin, "loginctl"), linger ? "exit 0" : "exit 1");
      writeScript(path.join(bin, "journalctl"), 'echo "the reason"; echo "$*" >&2');
      const aurral = (...args: string[]) =>
        spawnSync(path.join(root, "aurral"), args, {
          encoding: "utf8",
          cwd: root,
          env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
        });
      const calls = () => fs.readFileSync(path.join(root, "calls"), "utf8");
      const settings = path.join(home, ".aurral/aurral.env");
      const service = path.join(home, ".config/systemd/user/aurral.service");
      return { root, aurral, calls, settings, service };
    };

    test("remembers its options and keeps other settings", () => {
      const { root, aurral, calls, settings, service } = setup();
      const first = aurral("up", "--port", "4000", "--data-dir", "music data");
      assert.equal(first.status, 0, first.stderr);
      assert.match(first.stdout, /starts at boot/);
      assert.match(calls(), /enable aurral\n--user restart aurral/);
      assert.ok(fs.existsSync(service));

      fs.appendFileSync(settings, "OIDC_CLIENT_SECRET=a=b c\n");
      assert.equal(aurral("up", "--host", "127.0.0.1").status, 0);
      assert.deepEqual(fs.readFileSync(settings, "utf8").trim().split("\n"), [
        "OIDC_CLIENT_SECRET=a=b c",
        "PORT=4000",
        "AURRAL_HOST=127.0.0.1",
        `AURRAL_DATA_DIR=${root}/music data`,
      ]);
      assert.equal(fs.statSync(settings).mode & 0o777, 0o600);

      assert.equal(aurral("down").status, 0);
      assert.match(calls(), /disable --now aurral/);
      assert.equal(fs.existsSync(service), false);
      assert.ok(fs.existsSync(settings));
    });

    test("uninstall stops and removes Aurral, and keeps the data and settings", () => {
      const { root, aurral, calls, settings, service } = setup();
      const home = path.join(root, "home");
      const link = path.join(home, ".local/bin/aurral");
      const db = path.join(home, ".aurral/data/aurral.db");
      aurral("up");
      for (const dir of [
        path.dirname(link),
        path.dirname(db),
        path.join(home, ".aurral/versions/3.6.0"),
      ]) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(db, "music");
      fs.symlinkSync("versions/3.6.0", path.join(home, ".aurral/current"));
      fs.symlinkSync(path.join(home, ".aurral/current/aurral"), link);

      const result = aurral("uninstall");
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /your data is still in .*\.aurral\/data\n/);
      assert.match(calls(), /disable --now aurral/);
      assert.equal(fs.existsSync(service), false);
      assert.deepEqual(fs.readdirSync(path.dirname(link)), []);
      assert.deepEqual(fs.readdirSync(path.join(home, ".aurral")).sort(), ["aurral.env", "data"]);
      assert.equal(fs.readFileSync(db, "utf8"), "music");
      assert.ok(fs.existsSync(settings));
    });

    test("uninstall leaves another aurral command alone", () => {
      const { root, aurral } = setup();
      const other = path.join(root, "home/.local/bin/aurral");
      writeScript(other, "exit 0");
      assert.equal(aurral("uninstall").status, 0);
      assert.ok(fs.existsSync(other));
    });

    test("shows why the server stopped, and doesn't leave it restarting forever", () => {
      const { aurral, calls } = setup({ answers: false });
      const result = aurral("up");
      assert.equal(result.status, 1);
      assert.match(
        result.stderr,
        /the reason\naurral: Aurral 3\.6\.0 stopped while it was starting/,
      );
      assert.match(calls(), /stop aurral\n$/);
    });

    test("status says whether it runs, and logs shows its messages", () => {
      const { root, aurral } = setup();
      const before = aurral("status");
      assert.equal(before.status, 1);
      assert.match(before.stderr, /isn't running in the background\. To start it: aurral up/);
      aurral("up");
      assert.match(aurral("status").stderr, /has stopped\. To see why: aurral logs/);
      fs.writeFileSync(path.join(root, "active"), "");
      const running = aurral("status");
      assert.equal(running.status, 0, running.stderr);
      assert.match(running.stdout, /running in the background/);

      const logs = aurral("logs");
      assert.equal(logs.stdout, "the reason\n");
      assert.doesNotMatch(logs.stderr, /-f\b/);
      assert.match(aurral("logs", "--follow").stderr, /-f\b/);
      writeScript(path.join(root, "stand-ins/journalctl"), "exit 0");
      assert.match(aurral("logs").stderr, /can't read its messages\. Try: sudo journalctl/);
      assert.equal(aurral("status", "--follow").status, 2);
    });

    test("status says when a running server doesn't answer", () => {
      const { root, aurral, service } = setup({ answers: false });
      fs.mkdirSync(path.dirname(service), { recursive: true });
      fs.writeFileSync(service, "");
      fs.writeFileSync(path.join(root, "active"), "");
      const result = aurral("status");
      assert.equal(result.status, 1);
      assert.match(result.stderr, /running but doesn't answer/);
    });

    test("changes nothing when the port is taken", () => {
      const { aurral, settings, service } = setup();
      assert.equal(aurral("up", "--port", "80").status, 1);
      assert.equal(fs.existsSync(settings), false);
      assert.equal(fs.existsSync(service), false);
    });

    test("checks a new address without tripping over the port Aurral already holds", () => {
      const { root, aurral } = setup();
      aurral("up", "--port", "4000");
      fs.writeFileSync(path.join(root, "active"), "");
      aurral("up", "--host", "127.0.0.1");
      aurral("up", "--port", "5000");
      assert.equal(fs.readFileSync(path.join(root, "checked"), "utf8"), "4000\n0\n5000\n");
    });

    test("the update button hands the update to a process outside the service", () => {
      const { root, aurral } = setup();
      fs.mkdirSync(path.join(root, "home/.aurral"));
      writeScript(path.join(root, "install.sh"), 'echo "installing $AURRAL_VERSION"; exit 3');
      writeScript(
        path.join(root, "stand-ins/systemd-run"),
        `echo "$*" >> "${root}/calls"; while [ "$1" != sh ]; do shift; done; "$@"`,
      );
      assert.equal(aurral("update", "--detach", "3.7.0").status, 0);
      const log = path.join(root, "home/.aurral/update.log");
      assert.equal(fs.readFileSync(log, "utf8"), "Updating to 3.7.0\ninstalling 3.7.0\nexit 3\n");

      fs.writeFileSync(path.join(root, "active"), "");
      assert.match(aurral("update", "--detach", "3.7.0").stderr, /already running/);
    });

    test("says how to start at boot when this account may not set that up", () => {
      const result = setup({ linger: false }).aurral("up");
      assert.equal(result.status, 0);
      assert.match(result.stdout, /sudo loginctl enable-linger/);
    });
  });

  describe("aurral up on a Mac", () => {
    const setup = ({ answers = true, loggedIn = true } = {}) => {
      const root = makeTemp();
      const home = path.join(root, "A&B");
      const bin = path.join(root, "stand-ins");
      fs.mkdirSync(home);
      fs.copyFileSync(path.join(repo, "packaging/server/aurral"), path.join(root, "aurral"));
      fs.writeFileSync(path.join(root, "VERSION"), "3.6.0\n");
      writeScript(
        path.join(root, "bin/node"),
        `case "$2" in *fetch*) ${answers ? "exit 0" : "exit 1"} ;; esac`,
      );
      writeScript(path.join(bin, "uname"), '[ "$1" = -s ] && echo Darwin || echo Darwin arm64');
      for (const tool of ["systemctl", "loginctl", "journalctl", "systemd-run"]) {
        writeScript(path.join(bin, tool), "exit 99");
      }
      writeScript(
        path.join(bin, "launchctl"),
        `echo "$*" >> "${root}/calls"
case "$1 $2" in
  "print gui/"*/org.aurral.server)
    [ -f "${root}/loaded" ] || exit 113
    ${answers ? 'echo "	pid = 7"; echo "	last exit code = (never exited)"' : 'echo "	last exit code = 1"'} ;;
  "print "*) ${loggedIn ? "exit 0" : "exit 113"} ;;
  bootout*) rm "${root}/loaded" ;;
  bootstrap*) touch "${root}/loaded"; echo "the reason" > "${home}/.aurral/aurral.log" ;;
esac`,
      );
      const aurral = (...args: string[]) =>
        spawnSync(path.join(root, "aurral"), args, {
          encoding: "utf8",
          cwd: root,
          env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
        });
      const service = path.join(home, "Library/LaunchAgents/org.aurral.server.plist");
      const loaded = () => fs.existsSync(path.join(root, "loaded"));
      return { home, aurral, service, loaded };
    };

    test("starts at login, restarts, and stops", () => {
      const { home, aurral, service, loaded } = setup();
      assert.match(aurral("logs").stderr, /no messages yet/);
      const first = aurral("up");
      assert.equal(first.status, 0, first.stderr);
      assert.match(first.stdout, /starts when you log in/);
      assert.equal(aurral("status").status, 0);
      assert.equal(aurral("logs").stdout, "the reason\n");
      assert.match(fs.readFileSync(service, "utf8"), /A&amp;B\/\.aurral\/current\/aurral</);
      assert.equal(aurral("up").status, 0);
      assert.ok(fs.existsSync(path.join(home, ".aurral/aurral.log.old")));
      assert.ok(loaded());
      assert.equal(aurral("uninstall").status, 0);
      assert.equal(loaded(), false);
      assert.deepEqual(fs.readdirSync(path.join(home, ".aurral")).sort(), ["aurral.env", "data"]);
      aurral("up");

      assert.match(aurral("down").stdout, /won't start when you log in/);
      assert.equal(loaded(), false);
      assert.equal(fs.existsSync(service), false);
    });

    test("shows why the server stopped, and doesn't leave it restarting forever", () => {
      const { aurral, loaded } = setup({ answers: false });
      const result = aurral("up");
      assert.equal(result.status, 1);
      assert.match(
        result.stderr,
        /the reason\naurral: Aurral 3\.6\.0 stopped while it was starting/,
      );
      assert.equal(loaded(), false);
    });

    test("changes nothing when nobody is logged in", () => {
      const { aurral, service } = setup({ loggedIn: false });
      const result = aurral("up");
      assert.equal(result.status, 1);
      assert.match(result.stderr, /has to be logged in on this Mac's own screen/);
      assert.equal(fs.existsSync(service), false);
    });
  });

  test("aurral reset-password only runs on a server that is set up", () => {
    const root = makeTemp();
    fs.copyFileSync(path.join(repo, "packaging/server/aurral"), path.join(root, "aurral"));
    fs.writeFileSync(path.join(root, "VERSION"), "3.6.0\n");
    writeScript(path.join(root, "bin/node"), `touch "${root}/ran"`);
    const reset = (folder: string) =>
      spawnSync(path.join(root, "aurral"), ["reset-password", "--data-dir", folder], {
        encoding: "utf8",
        env: { HOME: root, PATH: "/usr/bin:/bin" },
      });
    const wrong = reset(path.join(root, "nothing"));
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /no Aurral database/);
    assert.equal(fs.existsSync(path.join(root, "ran")), false);
    fs.writeFileSync(path.join(root, "aurral.db"), "");
    fs.writeFileSync(path.join(root, "setup-token"), "secret");
    assert.match(reset(root).stderr, /no admin account yet/);
    assert.equal(fs.existsSync(path.join(root, "ran")), false);
    fs.rmSync(path.join(root, "setup-token"));
    assert.equal(reset(root).status, 0);
    assert.ok(fs.existsSync(path.join(root, "ran")));
  });
});
