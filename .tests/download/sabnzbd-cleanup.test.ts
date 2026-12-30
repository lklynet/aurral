import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {
  setupIsolatedBackend,
  cleanupIsolatedState,
  resetDatabase,
} from "../helpers/backendTestHarness.ts";

const [
  state,
  { db },
  { dbOps },
  { SabnzbdClient },
  { removeSabnzbdDownloadFolder },
  { syncPathMappings },
] = await setupIsolatedBackend(
  "sabnzbd-cleanup",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/sabnzbdClient.ts"),
  () => import("../../backend/services/usenetCleanup.ts"),
  () => import("../../backend/services/pathMappings.ts"),
);

let sequence = 0;
let root: string;

beforeEach(async () => {
  resetDatabase(db);
  syncPathMappings([]);
  root = path.join(state.baseDir, `completed-${++sequence}`);
  await fs.mkdir(path.join(root, "aurral", "release"), { recursive: true });
});

afterAll(() => cleanupIsolatedState(state));

const folder = () => path.join(root, "aurral", "release");
const remove = (
  historyItem: { storage: string; name?: string } = { storage: folder() },
  directories: { destDir: string; categoryDestDir?: string | null } = {
    destDir: root,
    categoryDestDir: "",
  },
) =>
  removeSabnzbdDownloadFolder(historyItem, directories, "aurral", {
    key: "sabnzbd",
    name: "SABnzbd",
  });
const exists = async (target: string) => Boolean(await fs.stat(target).catch(() => null));

test("removes SABnzbd's completed folder and keeps sibling downloads", async () => {
  const sibling = path.join(root, "aurral", "other");
  await fs.mkdir(sibling);
  await fs.writeFile(path.join(sibling, "track.flac"), "other download");
  await fs.writeFile(path.join(folder(), "unwanted.flac"), "unused audio");

  await remove();

  assert.equal(await exists(folder()), false);
  assert.equal(await fs.readFile(path.join(sibling, "track.flac"), "utf8"), "other download");
});

test("refuses anything but a download directly inside a completed folder", async () => {
  await fs.mkdir(path.join(folder(), "disc2"));
  await fs.writeFile(path.join(folder(), "track.flac"), "audio");
  for (const target of [
    root,
    path.join(root, "aurral"),
    path.join(folder(), "disc2"),
    path.join(folder(), "track.flac"),
  ]) {
    await assert.rejects(remove({ storage: target }), /not inside SABnzbd/);
    assert.equal(await exists(target), true);
  }
});

test.each([
  { shape: "a lone file", job: "release", storage: ["track.flac"] },
  { shape: "a lone folder", job: "release", storage: ["Artist - Album"] },
  { shape: "a lone file in a lone folder", job: "release", storage: ["Artist - Album", "a.flac"] },
  { shape: "a lone file, in a folder SABnzbd numbered", job: "release.1", storage: ["a.flac"] },
])("removes a download SABnzbd reports by $shape inside it", async ({ job, storage }) => {
  const download = path.join(root, "aurral", job);
  const sibling = path.join(root, "aurral", "other");
  const reported = path.join(download, ...storage);
  await fs.mkdir(sibling);
  await fs.mkdir(path.dirname(reported), { recursive: true });
  await (reported.endsWith(".flac") ? fs.writeFile(reported, "audio") : fs.mkdir(reported));
  if (job !== "release") await fs.rm(folder(), { recursive: true });

  await remove({ storage: reported, name: "release" });

  assert.equal(await exists(download), false);
  assert.equal(await exists(sibling), true);
});

test.each([
  { reason: "has a sibling above it", name: "release", sibling: "release/other.flac" },
  { reason: "sits in a folder not named for the job", name: "another job", sibling: null },
  { reason: "sits in a folder that only starts like the job", name: "rel", sibling: null },
  { reason: "comes with no job name", name: undefined, sibling: null },
  {
    reason: "comes with no category folder to check",
    name: "release",
    sibling: null,
    unread: true,
  },
])("keeps a download whose reported item $reason", async ({ name, sibling, unread }) => {
  const reported = path.join(folder(), "Artist - Album", "track.flac");
  await fs.mkdir(path.dirname(reported));
  await fs.writeFile(reported, "audio");
  if (sibling) await fs.writeFile(path.join(root, "aurral", sibling), "another download");

  await assert.rejects(
    remove({ storage: reported, name }, { destDir: root, categoryDestDir: unread ? null : "" }),
    /not inside SABnzbd/,
  );
  assert.equal(await exists(reported), true);
});

test("keeps a sibling download that a link in the reported path leads to", async () => {
  const sibling = path.join(root, "aurral", "release.1");
  await fs.mkdir(sibling);
  await fs.writeFile(path.join(sibling, "track.flac"), "another download");
  await fs.symlink(sibling, path.join(folder(), "only"));

  await assert.rejects(
    remove({ storage: path.join(folder(), "only", "track.flac"), name: "release" }),
    /not inside SABnzbd/,
  );
  assert.equal(await exists(path.join(sibling, "track.flac")), true);
});

test("keeps a file that lands beside the reported one during cleanup", async (t) => {
  const reported = path.join(folder(), "track.flac");
  const late = path.join(folder(), "late.flac");
  await fs.writeFile(reported, "audio");
  const rm = fs.rm;
  const spy = vi.spyOn(fs, "rm").mockImplementation(async (...args) => {
    await fs.writeFile(late, "another download");
    return rm(...args);
  });
  t.onTestFinished(() => spy.mockRestore());

  await assert.rejects(remove({ storage: reported, name: "release" }), /ENOTEMPTY/);

  assert.equal(await exists(reported), false);
  assert.equal(await exists(late), true);
});

test.each([
  { categoryDestDir: "release*", storage: ["track.flac"] },
  { categoryDestDir: "release/*", storage: ["track.flac"] },
  { categoryDestDir: "release*", storage: ["Artist - Album"] },
  { categoryDestDir: "release*", storage: [] },
])(
  "leaves the folder every job of a $categoryDestDir category shares",
  async ({ categoryDestDir, storage }) => {
    const shared = path.join(root, "release");
    const kept = path.join(shared, "Artist - Album", "track.flac");
    await fs.mkdir(path.dirname(kept), { recursive: true });
    await fs.writeFile(kept, "audio");
    if (storage[0] === "track.flac") await fs.rename(kept, path.join(shared, "track.flac"));

    await assert.rejects(
      remove(
        { storage: path.join(shared, ...storage), name: "release" },
        { destDir: root, categoryDestDir },
      ),
      /share one folder/,
    );
    assert.equal((await fs.readdir(shared, { recursive: true })).length > 0, true);
    assert.equal(await exists(path.join(shared, ...storage)), true);
  },
);

test("keeps a file SABnzbd left directly in a completed folder", async () => {
  const reported = path.join(root, "aurral", "track.flac");
  await fs.writeFile(reported, "audio");

  await assert.rejects(remove({ storage: reported }), /not a directory/);
  assert.equal(await exists(reported), true);
});

test("uses SABnzbd path mappings and refuses an unmapped Windows path", async () => {
  if (process.platform !== "win32") {
    await assert.rejects(
      remove({ storage: "D:\\completed\\aurral\\release" }, { destDir: "D:\\completed" }),
      /unmapped/,
    );
  }
  syncPathMappings([{ source: "sabnzbd", remote: "D:\\completed", local: root }]);

  await remove({ storage: "D:\\completed\\aurral\\release" }, { destDir: "D:\\completed" });

  assert.equal(await exists(folder()), false);
});

test("uses a SABnzbd path mapping scoped to the category folder", async () => {
  syncPathMappings([
    {
      source: "sabnzbd",
      remote: "D:\\completed\\aurral",
      local: path.join(root, "aurral"),
    },
  ]);

  await remove({ storage: "D:\\completed\\aurral\\release" }, { destDir: "D:\\completed" });

  assert.equal(await exists(folder()), false);
});

test("keeps history when cleanup is unsafe", async () => {
  const client = new SabnzbdClient({ category: "aurral" });
  const api = vi.spyOn(client, "api").mockImplementation(async (mode, params = {}) => {
    if (mode === "queue") return { queue: { slots: [] } };
    if (mode === "history" && params.name === "delete") return { status: true };
    if (mode === "history") return { history: { slots: [] } };
    return {};
  });
  vi.spyOn(client, "getDownloadDirectories").mockImplementation(async () => ({
    completedPath: "",
    categoryDestDir: "",
    destDir: root,
    interDir: "",
    mainDir: "",
  }));

  await assert.rejects(
    client.deleteHistoryItem("job", {
      deleteFiles: true,
      historyItem: { nzo_id: "job", storage: root },
    }),
    /not inside SABnzbd/,
  );
  assert.equal(
    api.mock.calls.some(([, params]) => params?.name === "delete"),
    false,
  );
});

const serveHistory = (
  key: "sabnzbd" | "tidarr",
  job: { nzo_id: string; status: string; storage: string; path: string; category?: string },
  categories: { name: string; dir: string }[] = [],
  others: { nzo_id: string; storage: string }[] = [],
) => {
  const client = new SabnzbdClient({ category: "aurral" }, key);
  let slots: { nzo_id: string; storage: string; status?: string; path?: string }[] = [
    job,
    ...others,
  ];
  vi.spyOn(client, "api").mockImplementation(async (mode, params = {}) => {
    if (mode === "queue") return { queue: { slots: [] } };
    if (mode === "get_config") {
      return params.section === "misc"
        ? { config: { misc: { complete_dir: root } } }
        : { config: { categories } };
    }
    if (params.name === "delete") {
      const removed = slots.filter((slot) => slot.nzo_id === params.value);
      slots = slots.filter((slot) => !removed.includes(slot));
      if (key === "sabnzbd" && params.del_files === 1) {
        for (const slot of removed) {
          if (slot.status === "Failed" && slot.path) {
            await fs.rm(slot.path, { recursive: true, force: true });
          }
        }
      }
      return { status: true };
    }
    return { history: { slots } };
  });
  return { client, listed: () => slots.length > 0 };
};

test.each([
  { layout: "relative", directory: () => "aurral" },
  { layout: "absolute", directory: () => path.join(root, "aurral") },
])("removes a completed single-file download in a $layout category", async ({ directory }) => {
  const reported = path.join(root, "aurral", "track.flac");
  const sibling = path.join(root, "aurral", "other.flac");
  await fs.writeFile(reported, "audio");
  await fs.writeFile(sibling, "unrelated audio");
  const { client, listed } = serveHistory(
    "sabnzbd",
    {
      nzo_id: "job",
      status: "Completed",
      storage: reported,
      path: path.join(root, "incomplete", "release"),
      category: "aurral",
    },
    [{ name: "aurral", dir: directory() }],
  );

  assert.equal(await client.deleteHistoryItem("job", { deleteFiles: true }), true);
  assert.equal(await exists(reported), false);
  assert.equal(await fs.readFile(sibling, "utf8"), "unrelated audio");
  assert.equal(listed(), false);
  assert.ok(
    vi
      .mocked(client.api)
      .mock.calls.some(
        ([mode, params]) =>
          mode === "history" && params?.name === "delete" && params.del_files === 0,
      ),
  );
});

test("keeps a completed file at the top-level destination", async () => {
  const reported = path.join(root, "track.flac");
  await fs.writeFile(reported, "audio");
  const { client, listed } = serveHistory(
    "sabnzbd",
    {
      nzo_id: "job",
      status: "Completed",
      storage: reported,
      path: path.join(root, "incomplete", "release"),
      category: "aurral",
    },
    [{ name: "aurral", dir: root }],
  );

  await assert.rejects(client.deleteHistoryItem("job", { deleteFiles: true }), /not a directory/);
  assert.equal(await exists(reported), true);
  assert.equal(listed(), true);
});

test("keeps history while the completed category is unavailable", async () => {
  const categoryDir = path.join(root, "music");
  const job = {
    nzo_id: "job",
    status: "Completed",
    storage: path.join(categoryDir, "release"),
    path: path.join(root, "incomplete", "release"),
    category: "aurral",
  };
  const { client, listed } = serveHistory("sabnzbd", job, [{ name: "aurral", dir: categoryDir }]);

  await assert.rejects(client.deleteHistoryItem("job", { deleteFiles: true }), /unavailable/);
  assert.equal(listed(), true);
  await fs.mkdir(categoryDir);
  assert.equal(await client.deleteHistoryItem("job", { deleteFiles: true }), true);
  assert.equal(listed(), false);
});

test("removes history for an absent download in the old destination", async () => {
  const job = {
    nzo_id: "job",
    status: "Completed",
    storage: path.join(root, "old-release"),
    path: path.join(root, "incomplete", "release"),
    category: "aurral",
  };
  const { client, listed } = serveHistory("sabnzbd", job, [
    { name: "aurral", dir: path.join(root, "new-category") },
  ]);

  assert.equal(await client.deleteHistoryItem("job", { deleteFiles: true }), true);
  assert.equal(listed(), false);
});

test.each([
  { name: "in the temporary folder", storage: "incomplete/release" },
  { name: "in the completed folder", storage: "aurral/_FAILED_release" },
])("removes a failed job left $name with its history", async ({ storage }) => {
  const temporary = path.join(root, "incomplete", "release");
  const sibling = path.join(root, "incomplete", "other");
  const job = {
    nzo_id: "job",
    status: "Failed",
    storage: path.join(root, storage),
    path: temporary,
  };
  for (const dir of [temporary, sibling, job.storage]) await fs.mkdir(dir, { recursive: true });
  const { client, listed } = serveHistory("sabnzbd", job);

  assert.equal(await client.deleteHistoryItem("job", { deleteFiles: true }), true);

  assert.equal(await exists(temporary), false);
  assert.equal(await exists(job.storage), false);
  assert.equal(await exists(sibling), true);
  assert.equal(listed(), false);
});

test.each([
  {
    name: "a completed job in the temporary folder",
    key: "sabnzbd",
    status: "Completed",
    storage: "incomplete/release",
  },
  {
    name: "a failed job SABnzbd moved",
    key: "sabnzbd",
    status: "Failed",
    storage: "elsewhere/_FAILED_release",
  },
  { name: "a failed Tidarr job", key: "tidarr", status: "Failed", storage: "incomplete/release" },
] as const)("refuses $name outside the completed folders", async ({ key, status, storage }) => {
  const job = {
    nzo_id: "job",
    status,
    storage: path.join(root, storage),
    path: path.join(root, "incomplete", "release"),
  };
  await fs.mkdir(job.storage, { recursive: true });
  const { client, listed } = serveHistory(key, job);

  await assert.rejects(client.deleteHistoryItem("job", { deleteFiles: true }), /not inside/);

  assert.equal(await exists(job.storage), true);
  assert.equal(listed(), true);
});

test.each([
  { state: "shared by every job", categories: [{ name: "shared", dir: "release*" }] },
  { state: "gone from SABnzbd", categories: [{ name: "aurral", dir: "" }] },
])("keeps a lone file when its job's own category is $state", async ({ categories }) => {
  const reported = path.join(root, "release", "track.flac");
  await fs.mkdir(path.dirname(reported));
  await fs.writeFile(reported, "audio");
  const job = {
    nzo_id: "job",
    name: "release",
    status: "Completed",
    category: "shared",
    storage: reported,
    path: path.join(root, "incomplete", "release"),
  };
  const { client, listed } = serveHistory("sabnzbd", job, categories);

  await assert.rejects(
    client.deleteHistoryItem("job", { deleteFiles: true }),
    /share one folder|not inside SABnzbd/,
  );

  assert.equal(await exists(reported), true);
  assert.equal(listed(), true);
});

test("keeps a folder that another job reports a file in", async () => {
  const album = path.join(root, "release", "Album");
  await fs.mkdir(album, { recursive: true });
  for (const file of ["booklet.pdf", "01.flac"]) await fs.writeFile(path.join(album, file), "x");
  const job = {
    nzo_id: "job",
    name: "release",
    status: "Completed",
    category: "aurral",
    storage: album,
    path: path.join(root, "incomplete", "release"),
  };
  const { client, listed } = serveHistory(
    "sabnzbd",
    job,
    [{ name: "aurral", dir: "music" }],
    [{ nzo_id: "booklet", storage: path.join(album, "booklet.pdf") }],
  );

  await assert.rejects(client.deleteHistoryItem("job", { deleteFiles: true }), /another download/);

  assert.deepEqual((await fs.readdir(album)).sort(), ["01.flac", "booklet.pdf"]);
  assert.equal(listed(), true);
});

test("the last history item sharing a completed folder removes it", async () => {
  const client = new SabnzbdClient({ category: "aurral" });
  const history = ["first", "second"].map((nzo_id) => ({ nzo_id, storage: folder() }));
  vi.spyOn(client, "getDownloadDirectories").mockImplementation(async () => ({
    completedPath: "",
    categoryDestDir: "",
    destDir: root,
    interDir: "",
    mainDir: "",
  }));
  vi.spyOn(client, "api").mockImplementation(async (mode, params = {}) => {
    if (mode === "queue") return { queue: { slots: [] } };
    if (mode === "history" && params.name === "delete") {
      history.splice(
        history.findIndex((item) => item.nzo_id === params.value),
        1,
      );
      return { status: true };
    }
    return { history: { slots: [...history] } };
  });

  await Promise.all(
    history.map((item) =>
      client.deleteHistoryItem(item.nzo_id, { deleteFiles: true, historyItem: item }),
    ),
  );

  assert.equal(history.length, 0);
  assert.equal(await exists(folder()), false);
});

test("case-sensitive SABnzbd folders are not treated as shared", async () => {
  if (process.platform === "win32") return;
  const client = new SabnzbdClient({ category: "aurral" });
  vi.spyOn(client, "api").mockImplementation(async (mode) => {
    if (mode === "queue") {
      return { queue: { slots: [{ nzo_id: "other", storage: "/complete/album" }] } };
    }
    return { history: { slots: [] } };
  });

  assert.equal(
    await client.sharesDownloadFolder({ nzo_id: "job", storage: "/complete/Album" }),
    false,
  );
});

test.each(["Music", "..music"])(
  "refuses a completed folder that contains the music library %s",
  async (library) => {
    dbOps.updateSettings({
      ...dbOps.getSettings(),
      downloadFolderPath: path.join(folder(), library),
    });
    await fs.mkdir(path.join(folder(), library), { recursive: true });

    await assert.rejects(remove(), /music library/);

    assert.equal(await exists(folder()), true);
  },
);

test("refuses a completed folder that contains a read-only folder", async (t) => {
  const musicLibrary = path.join(folder(), "Music");
  await fs.mkdir(musicLibrary, { recursive: true });
  dbOps.setJSONSetting("readOnlyFolders", [musicLibrary]);
  t.onTestFinished(() => dbOps.setJSONSetting("readOnlyFolders", []));

  await assert.rejects(remove(), /music library/);
  assert.equal(await exists(folder()), true);
});
