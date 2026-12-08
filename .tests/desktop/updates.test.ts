import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import type { UpdateState } from "../../lib/desktop.ts";
import { normalizeDesktopUpdateReleaseNotes } from "../../desktop/src/releaseNotes.ts";
import { createUpdates, type Updater } from "../../desktop/src/updates.ts";
import { formatDiscordReleaseNotes } from "../../scripts/announce-release.ts";
import {
  assembleReleaseNotes,
  formatReleaseSummary,
} from "../../scripts/generate-release-notes.ts";

const release = (
  version: string,
  options: {
    releaseName?: string;
    releaseNotes?: string | Array<{ version: string; note: string | null }>;
    releaseDate?: string;
  } = {},
) => ({
  isUpdateAvailable: true,
  updateInfo: {
    version,
    files: [],
    path: "",
    sha512: "",
    releaseDate: options.releaseDate ?? "",
    ...(options.releaseName !== undefined && { releaseName: options.releaseName }),
    ...(options.releaseNotes !== undefined && { releaseNotes: options.releaseNotes }),
  },
});

const setup = (
  overrides: Partial<Updater>,
  stopServer: () => Promise<void> = async () => {},
  channel: "stable" | "nightly" = "stable",
  fetchImpl: typeof fetch = async () => new Response(null, { status: 404 }),
) => {
  const seen: UpdateState[] = [];
  const calls: string[] = [];
  const updater: Updater = {
    autoDownload: true,
    allowPrerelease: true,
    channel: null,
    fullChangelog: false,
    setFeedURL: () => {},
    checkForUpdates: async () => null,
    downloadUpdate: async () => [],
    quitAndInstall: (isSilent, isForceRunAfter) =>
      calls.push(`quitAndInstall:${isSilent}:${isForceRunAfter}`),
    ...overrides,
  };
  const updates = createUpdates({
    updater,
    enabled: true,
    channel,
    onChange: (state) => seen.push(state),
    beforeInstall: async () => {
      calls.push("beforeInstall");
      await stopServer();
    },
    afterFailedInstall: () => calls.push("afterFailedInstall"),
    fetchImpl,
  });
  return { updates, updater, seen, calls };
};

test("checks report a release without desktop builds yet as up to date", async () => {
  const missing = Object.assign(new Error("Cannot find latest-mac.yml"), {
    code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND",
  });
  let failure: Error = missing;
  const { updates, seen } = setup({
    checkForUpdates: async () => {
      throw failure;
    },
  });
  await updates.check();
  assert.deepEqual(updates.state(), { status: "current" });
  failure = new Error("offline");
  await updates.check();
  assert.deepEqual(updates.state(), { status: "failed", version: null });
  assert.deepEqual(
    seen.map(({ status }) => status),
    ["checking", "current", "checking", "failed"],
  );
});

test("background checks stay quiet unless they find an update", async () => {
  const nothing = setup({
    checkForUpdates: async () => {
      throw new Error("offline");
    },
  });
  await nothing.updates.start();
  assert.equal(nothing.updater.autoDownload, false);
  assert.equal(nothing.updater.allowPrerelease, false);
  assert.deepEqual(nothing.seen, []);

  const found = setup(
    {
      checkForUpdates: async () =>
        release("3.3.1-nightly.20261207.1382", {
          releaseDate: "2026-12-07T21:43:12.493Z",
          releaseNotes: [
            {
              version: "3.3.1-nightly.20261207.1382",
              note: "<h2>What's Changed</h2><ul><li>feat(player): add Now Playing tab by @a in https://github.com/lklynet/aurral/pull/2639</li></ul>",
            },
            {
              version: "3.3.1-nightly.20261206.1370",
              note: "## What's Changed\n* fix: symbol artist names in https://github.com/lklynet/aurral/pull/2638\n**Full Changelog**: https://github.com/lklynet/aurral/compare/a...b",
            },
          ],
        }),
    },
    undefined,
    "nightly",
  );
  await found.updates.start();
  assert.equal(found.updater.channel, "nightly");
  assert.equal(found.updater.allowPrerelease, true);
  assert.equal(found.updater.fullChangelog, true);
  assert.deepEqual(found.seen, [
    {
      status: "available",
      version: "3.3.1-nightly.20261207.1382",
      releaseNotes: [
        {
          version: "3.3.1-nightly.20261207.1382",
          releasedAt: "2026-12-07T21:43:12.493Z",
          items: ["feat(player): add Now Playing tab by @a"],
          totalItems: 1,
        },
        {
          version: "3.3.1-nightly.20261206.1370",
          releasedAt: "2026-12-06",
          items: ["fix: symbol artist names"],
          totalItems: 1,
        },
      ],
      omittedReleaseCount: 0,
    },
  ]);
});

test("update and restart installs once downloaded, and recovers when installing fails", async () => {
  const { updates, calls, seen } = setup({ checkForUpdates: async () => release("2.2.0") });
  await updates.check();
  await updates.download(true);
  assert.deepEqual(calls, ["beforeInstall", "quitAndInstall:false:true"]);
  updates.onError();
  await Promise.resolve();
  assert.deepEqual(updates.state(), { status: "failed", version: "2.2.0" });
  assert.deepEqual(calls, ["beforeInstall", "quitAndInstall:false:true", "afterFailedInstall"]);
  assert.deepEqual(
    seen.map(({ status }) => status),
    ["checking", "available", "downloading", "ready", "failed"],
  );
});

test("a failure while the server stops skips the install and restarts the server after", async () => {
  let stopped = () => {};
  const { updates, calls } = setup(
    { checkForUpdates: async () => release("2.2.0") },
    () => new Promise((resolve) => (stopped = resolve)),
  );
  await updates.check();
  await updates.download(false);
  const installing = updates.install();
  updates.onError();
  await Promise.resolve();
  assert.deepEqual(calls, ["beforeInstall"]);
  stopped();
  await installing;
  assert.deepEqual(calls, ["beforeInstall", "afterFailedInstall"]);
});

test("stable updates reject mismatched Atom feed notes and fall back to the release tag body", async () => {
  const requested: string[] = [];
  const { updates } = setup(
    {
      checkForUpdates: async () =>
        release("3.3.0", {
          releaseName: "Aurral Nightly 3.3.1-nightly.20261207.1382",
          releaseNotes: "- wrong nightly note",
          releaseDate: "2026-12-01T00:00:00.000Z",
        }),
    },
    undefined,
    "stable",
    async (input) => {
      requested.push(String(input));
      return new Response(
        JSON.stringify({
          body: "3.3.0 is a big release.\n\n## What's new\n\n- **Aurral Desktop** is now available.",
        }),
        { status: 200 },
      );
    },
  );
  await updates.check();
  assert.deepEqual(requested, ["https://api.github.com/repos/lklynet/aurral/releases/tags/v3.3.0"]);
  assert.deepEqual(updates.state(), {
    status: "available",
    version: "3.3.0",
    releaseNotes: [
      {
        version: "3.3.0",
        releasedAt: "2026-12-01T00:00:00.000Z",
        intro: "3.3.0 is a big release.",
        items: ["**Aurral Desktop** is now available."],
        totalItems: 1,
      },
    ],
    omittedReleaseCount: 0,
  });
});

test("generated release notes round-trip through desktop release-notes normalization", () => {
  const commits = [
    { subject: "feat(player): add Now Playing tab", author: "Lee" },
    { subject: "fix: symbol artist names", author: "Alex" },
    { subject: "perf: faster library scan", author: "Lee" },
  ];
  const summary = formatReleaseSummary(commits, [
    {
      label: "Now Playing tab",
      detail: "Inspect the current track from the player rail.",
      commits: [1],
    },
  ]);
  assert.ok(summary);
  const body = assembleReleaseNotes(
    "3.3.1-nightly.20261207.1382",
    commits.length,
    2,
    summary,
    "## What's Changed\n* feat(player): add Now Playing tab",
  );
  assert.deepEqual(
    normalizeDesktopUpdateReleaseNotes(body, "3.3.1-nightly.20261207.1382", "nightly"),
    {
      releaseNotes: [
        {
          version: "3.3.1-nightly.20261207.1382",
          releasedAt: "2026-12-07",
          stats: "3 changes from 2 contributors",
          items: ["**Now Playing tab.** Inspect the current track from the player rail."],
          totalItems: 1,
          footer: "Plus 2 more bug fixes and improvements.",
        },
      ],
      omittedReleaseCount: 0,
    },
  );
  assert.equal(
    formatDiscordReleaseNotes(body),
    [
      "**v3.3.1-nightly.20261207.1382** · 3 changes from 2 contributors",
      "",
      "- **Now Playing tab.** Inspect the current track from the player rail.",
      "",
      "### Plus 2 more bug fixes and improvements.",
    ].join("\n"),
  );
});
