import assert from "node:assert/strict";
import { afterAll, test } from "vite-plus/test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";

const [isolatedState, progressModule, indexService] = await setupIsolatedBackend(
  "library-scan-progress",
  () => import("../../backend/services/libraryScanProgress.ts"),
  () => import("../../backend/services/libraryIndexService.ts"),
);
const { createLibraryScanProgress, readLibraryScanProgress } = progressModule;

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

const word = (value: number) => {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value);
  return buffer;
};

async function writeTrack(filePath: string, title: string, trackMbid: string) {
  const tags = [
    "ARTIST=Progress Artist",
    "ALBUM=Progress Album",
    `TITLE=${title}`,
    "MUSICBRAINZ_ALBUMARTISTID=78787878-7878-4787-8787-787878787878",
    "MUSICBRAINZ_ALBUMID=90909090-9090-4909-8909-909090909090",
    `MUSICBRAINZ_TRACKID=${trackMbid}`,
  ];
  const comment = Buffer.concat([
    word(0),
    word(tags.length),
    ...tags.flatMap((tag) => {
      const buffer = Buffer.from(tag);
      return [word(buffer.length), buffer];
    }),
  ]);
  const streamInfo = Buffer.alloc(34);
  streamInfo.writeUInt16BE(4096, 0);
  streamInfo.writeUInt16BE(4096, 2);
  streamInfo.writeUInt32BE((44100 << 12) | (1 << 9) | (15 << 4), 10);
  const header = Buffer.alloc(4);
  header[0] = 0x84;
  header.writeUIntBE(comment.length, 1, 3);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(
    filePath,
    Buffer.concat([Buffer.from("fLaC"), Buffer.from([0, 0, 0, 34]), streamInfo, header, comment]),
  );
}

function recordProgress() {
  const counted: [number, number][] = [];
  const totals = new Map<string, number[]>();
  const done = new Map<string, number>();
  let steps = 0;
  return {
    counted,
    totals,
    done,
    get steps() {
      return steps;
    },
    tracker: {
      counted: (value: number, total: number) => void counted.push([value, total]),
      part: (key: string) => ({
        total: (count: number) => void totals.set(key, [...(totals.get(key) ?? []), count]),
        done: (count: number) => void done.set(key, (done.get(key) ?? 0) + count),
      }),
      step: () => void (steps += 1),
    },
  };
}

test("a scan's progress is saved at most once a second, and a stage change is saved at once", () => {
  let now = 0;
  const progress = createLibraryScanProgress(41, 3, () => now);
  const library = progress.part("aurral");
  library.total(10);
  assert.deepEqual(readLibraryScanProgress(41), { stage: "files", done: 0, total: 10 });
  assert.equal(readLibraryScanProgress(42), null);

  now = 500;
  library.done(4);
  assert.deepEqual(readLibraryScanProgress(41), { stage: "files", done: 0, total: 10 });
  now = 1000;
  library.done(10);
  assert.deepEqual(
    readLibraryScanProgress(41),
    { stage: "files", done: 14, total: 14 },
    "a folder holding more files than expected raises the total",
  );

  now = 1100;
  progress.step();
  assert.deepEqual(readLibraryScanProgress(41), { stage: "finishing", done: 1, total: 3 });
});

test("a first scan counts the Library's audio files, and later scans expect what the index holds", async () => {
  const root = path.join(isolatedState.dataDir, "music-progress");
  await writeTrack(path.join(root, "A", "one.flac"), "One", "12341234-1234-4123-8123-000000000001");
  await writeTrack(path.join(root, "A", "two.flac"), "Two", "12341234-1234-4123-8123-000000000002");
  await writeTrack(
    path.join(root, "B", "Disc 1", "three.flac"),
    "Three",
    "12341234-1234-4123-8123-000000000003",
  );
  await writeFile(path.join(root, "B", "cover.jpg"), "not audio");

  const first = recordProgress();
  await indexService.scanConfiguredLibrary({
    musicRoot: root,
    includeReadOnly: false,
    progress: first.tracker,
  });
  assert.deepEqual(first.counted, [
    [0, 2],
    [1, 2],
    [2, 2],
  ]);
  assert.deepEqual(first.totals.get("aurral"), [3, 3]);
  assert.equal(first.done.get("aurral"), 3);
  assert.equal(first.steps, indexService.LIBRARY_INDEX_FINISHING_STEPS);

  await writeTrack(
    path.join(root, "C", "four.flac"),
    "Four",
    "12341234-1234-4123-8123-000000000004",
  );
  const second = recordProgress();
  await indexService.scanConfiguredLibrary({
    musicRoot: root,
    includeReadOnly: false,
    progress: second.tracker,
  });
  assert.deepEqual(second.counted, [], "a Library scanned before is not counted again");
  assert.deepEqual(second.totals.get("aurral"), [3, 4]);
  assert.equal(second.done.get("aurral"), 4);
});
