import { audioMetadata } from "./fixtures.ts";
import { test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { IAudioMetadata, ICommonTagsResult } from "music-metadata";
import type { ReleaseManifest } from "../../backend/services/releaseManifest.ts";
import { assignDownloadedAlbumFiles } from "../../backend/services/albumReleaseAssignment.ts";
import { lookupIds } from "../../backend/services/providers/metadataProvider.ts";
import { requireFixture } from "../playlists/fixtures.ts";

vi.mock("../../backend/services/providers/metadataProvider.ts", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../backend/services/providers/metadataProvider.ts")
  >()),
  lookupIds: vi.fn(),
}));

const audioFixture = async (filePath: string) => {
  await writeFile(filePath, "");
  await truncate(filePath, 40000000);
};

test("an unverified album must contain the pinned complete edition before importing one wanted track", async () => {
  const root = await mkdtemp(join(tmpdir(), "aurral-pinned-single-"));
  try {
    const paths = ["01 First.flac", "02 Second.flac", "03 Bonus.flac"].map((name) =>
      join(root, name),
    );
    for (const filePath of paths) await audioFixture(filePath);
    const tracks = ["First", "Second"].map((title, index) => ({
      title,
      artists: ["The Band"],
      durationMs: 200000 + index * 1000,
      trackNumber: index + 1,
      discNumber: 1,
      artistAliases: [],
      recordingMbidAliases: [],
      recordingMbid: null,
      pressingDurationsMs: [],
    }));
    const manifest = {
      releaseMbid: "expected-edition",
      releaseGroupMbid: "album-group",
      title: "Album",
      artistNames: ["The Band"],
      compilation: false,
      secondaryTypes: [],
      tracks,
    };
    const jobs = [
      {
        id: "wanted-second",
        artistName: "The Band",
        albumName: "Album",
        trackName: "Second",
        durationMs: 201000,
        trackNumber: 2,
        discNumber: 1,
        albumTrackTitles: ["First", "Second"],
      },
    ];
    const parsed = new Map(
      paths.map((filePath, index) => [
        filePath,
        {
          ...fileTags(requireFixture(["First", "Second", "Bonus"][index]), index + 1, 200 + index),
        },
      ]),
    );
    const assign = (filePaths: string[], verified: boolean = false) =>
      assignDownloadedAlbumFiles({
        jobs,
        filePaths,
        source: "usenet",
        manifest,
        verified,
        parseAudio: async (filePath) => {
          const tags = parsed.get(filePath);
          assert.ok(tags);
          return tags;
        },
      });
    const bonus = await assign(paths);
    assert.deepEqual(
      bonus.accepted.map(({ jobId, filePath }) => [jobId, filePath]),
      [["wanted-second", paths[1]]],
    );
    assert.deepEqual([...(await assign([requireFixture(paths[1])])).accepted], []);
    const complete = await assign(paths.slice(0, 2));
    assert.deepEqual(
      complete.accepted.map(({ jobId, filePath }) => [jobId, filePath]),
      [["wanted-second", paths[1]]],
    );
    const preverified = await assign([requireFixture(paths[1])], true);
    assert.deepEqual(
      preverified.accepted.map(({ jobId, filePath }) => [jobId, filePath]),
      [["wanted-second", paths[1]]],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const fileTags = (
  title: string,
  no: number,
  duration: number,
  extra: Partial<ICommonTagsResult> = {},
): IAudioMetadata =>
  audioMetadata({
    common: {
      title,
      artist: "The Band",
      album: "Album",
      trackNumber: no,
      ...extra,
    },
    format: {
      tagTypes: [],
      trackInfo: [],
      duration,
      lossless: true,
      sampleRate: 44100,
      bitsPerSample: 16,
      container: "FLAC",
    },
  });

function pinned(
  releaseMbid: string,
  tracks: (Pick<ReleaseManifest["tracks"][number], "title"> &
    Partial<ReleaseManifest["tracks"][number]>)[],
): ReleaseManifest {
  return {
    releaseMbid,
    releaseGroupMbid: "album-group",
    title: "Album",
    artistNames: ["The Band"],
    compilation: false,
    secondaryTypes: [],
    tracks: tracks.map((track) => ({
      artists: ["The Band"],
      artistAliases: [],
      durationMs: null,
      trackNumber: null,
      recordingMbidAliases: [],
      recordingMbid: null,
      pressingDurationsMs: [],
      discNumber: 1,
      ...track,
    })),
  };
}

test("album assignment fills only verified sibling jobs and never reuses a file", async () => {
  const root = await mkdtemp(join(tmpdir(), "aurral-album-assignment-"));
  try {
    const paths = ["02 Second.flac", "01 First.flac", "03 First (Live).flac"].map((name) =>
      join(root, name),
    );
    for (const filePath of paths) await audioFixture(filePath);
    const parsed = new Map([
      [paths[0], fileTags("Second", 2, 201)],
      [paths[1], fileTags("First", 1, 200)],
      [paths[2], fileTags("First (Live)", 3, 200)],
    ]);
    const manifest = pinned(
      "edition",
      ["First", "Second", "Third"].map((title, index) => ({
        title,
        trackNumber: index + 1,
        durationMs: 200000 + index * 1000,
      })),
    );
    const jobs = ["First", "Second", "Third"].map((trackName: string, index) => ({
      id: trackName.toLowerCase(),
      trackName,
      artistName: "The Band",
      albumName: "Album",
      durationMs: 200000 + index * 1000,
      trackNumber: index + 1,
    }));
    const assign = (verified: boolean) =>
      assignDownloadedAlbumFiles({
        jobs,
        filePaths: [...paths, requireFixture(paths[0]), join(root, "missing.flac")],
        source: "deemix",
        manifest,
        verified,
        parseAudio: async (filePath) => {
          const tags = parsed.get(filePath);
          assert.ok(tags);
          return tags;
        },
      });
    const result = await assign(true);
    assert.deepEqual(
      result.accepted.map(({ jobId, filePath }) => [jobId, filePath]),
      [
        ["first", paths[1]],
        ["second", paths[0]],
      ],
    );
    assert.deepEqual([...(await assign(false)).accepted], []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unverified album accepts a featured track whose first artist tag is the guest", async () => {
  const root = await mkdtemp(join(tmpdir(), "aurral-album-featured-"));
  try {
    const paths = ["01. First.flac", "02. Second (feat. A Guest).flac"].map((name) =>
      join(root, "The Band", "Album", name),
    );
    await mkdir(dirname(requireFixture(paths[0])), { recursive: true });
    for (const filePath of paths) await audioFixture(filePath);
    const parsed = new Map([
      [paths[0], fileTags("First", 1, 200)],
      [
        paths[1],
        fileTags("Second (feat. A Guest)", 2, 201, {
          artist: "A Guest",
          artists: ["A Guest", "The Band"],
        }),
      ],
    ]);
    const manifest = pinned(
      "edition",
      ["First", "Second"].map((title, index) => ({
        title,
        trackNumber: index + 1,
        durationMs: 200000 + index * 1000,
      })),
    );
    const jobs = ["First", "Second"].map((trackName: string, index) => ({
      id: trackName.toLowerCase(),
      trackName,
      artistName: "The Band",
      albumName: "Album",
      durationMs: 200000 + index * 1000,
      trackNumber: index + 1,
    }));
    const result = await assignDownloadedAlbumFiles({
      jobs,
      filePaths: paths,
      source: "tidarr",
      manifest,
      parseAudio: async (filePath) => {
        const tags = parsed.get(filePath);
        assert.ok(tags);
        return tags;
      },
    });
    assert.deepEqual(
      result.accepted.map(({ jobId, filePath }) => [jobId, filePath]),
      [
        ["first", paths[0]],
        ["second", paths[1]],
      ],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an album import refuses only the files too small to hold their length", async () => {
  const root = await mkdtemp(join(tmpdir(), "aurral-album-silence-"));
  try {
    const titles = ["First", "Second", "Third"];
    const paths = titles.map((title, index) => join(root, `0${index + 1} ${title}.flac`));
    for (const [index, filePath] of paths.entries()) {
      await promisify(execFile)("ffmpeg", [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        index === 1 ? "anullsrc=r=44100:cl=stereo" : "sine=f=440",
        "-t",
        "20",
        "-c:a",
        "flac",
        "-metadata",
        `title=${titles[index]}`,
        "-metadata",
        "artist=The Band",
        "-metadata",
        "album=Album",
        "-metadata",
        `track=${index + 1}`,
        filePath,
      ]);
    }
    const manifest = pinned(
      "edition",
      titles.map((title, index) => ({ title, trackNumber: index + 1, durationMs: 20000 })),
    );
    const jobs = titles.map((trackName: string, index) => ({
      id: trackName.toLowerCase(),
      trackName,
      artistName: "The Band",
      albumName: "Album",
      durationMs: 20000,
      trackNumber: index + 1,
    }));
    for (const verified of [true, false]) {
      const result = await assignDownloadedAlbumFiles({
        jobs,
        filePaths: paths,
        source: "soulseek",
        manifest,
        verified,
      });
      assert.deepEqual(
        result.accepted.map(({ jobId, filePath }) => [jobId, filePath]),
        [
          ["first", paths[0]],
          ["third", paths[2]],
        ],
        `verified ${verified}`,
      );
      assert.deepEqual(
        result.rejected.map(({ jobId }) => jobId),
        ["second"],
        `verified ${verified}`,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("album assignment places files on the pinned edition, not the requested numbers", async () => {
  const root = await mkdtemp(join(tmpdir(), "aurral-album-edition-"));
  try {
    const titles = ["Intro", "First", "Second", "Third"];
    const paths = titles.map((title, index) => join(root, `0${index + 1} ${title}.flac`));
    for (const filePath of paths) await audioFixture(filePath);
    const parsed = new Map(
      paths.map((filePath, index) => [
        filePath,
        fileTags(requireFixture(titles[index]), index + 1, index ? 199 + index : 60),
      ]),
    );
    const manifest = pinned(
      "edition",
      titles.map((title, index) => ({
        title,
        trackNumber: index + 1,
        durationMs: index ? (199 + index) * 1000 : 60000,
      })),
    );
    const jobs = [
      {
        id: "first",
        trackName: "First",
        artistName: "The Band",
        albumName: "Album",
        durationMs: 200000,
        trackNumber: 1,
        albumTrackTitles: ["First", "Second", "Third"],
      },
      {
        id: "second",
        trackName: "Second",
        artistName: "The Band",
        albumName: "Album",
        durationMs: 201000,
        trackNumber: 2,
        albumTrackTitles: ["First", "Second", "Third"],
      },
    ];
    const assign = (filePaths: string[]) =>
      assignDownloadedAlbumFiles({
        jobs,
        filePaths,
        source: "usenet",
        manifest,
        parseAudio: async (filePath) => {
          const tags = parsed.get(filePath);
          assert.ok(tags);
          return tags;
        },
      });
    const result = await assign(paths);
    assert.deepEqual(
      result.accepted.map(({ jobId, trackNumber }) => [jobId, trackNumber]),
      [
        ["first", 2],
        ["second", 3],
      ],
    );

    const themes = ["02 Theme.flac", "06 Theme.flac"].map((name) => join(root, name));
    for (const filePath of themes) await audioFixture(filePath);
    parsed
      .set(requireFixture(themes[0]), fileTags("Theme", 2, 90))
      .set(requireFixture(themes[1]), fileTags("Theme", 6, 90));
    const repeated = await assignDownloadedAlbumFiles({
      jobs: [6, 2].map((trackNumber) => ({
        id: `theme-${trackNumber}`,
        trackName: "Theme",
        artistName: "The Band",
        albumName: "Album",
        durationMs: 90000,
        trackNumber,
        trackMbid: "theme",
      })),
      filePaths: themes,
      source: "soulseek",
      verified: true,
      manifest: pinned(
        "reprise",
        [2, 6].map((trackNumber) => ({
          title: "Theme",
          trackNumber,
          durationMs: 90000,
          recordingMbid: "theme",
        })),
      ),
      parseAudio: async (filePath) => {
        const tags = parsed.get(filePath);
        assert.ok(tags);
        return tags;
      },
    });
    assert.deepEqual(repeated.accepted.map(({ jobId, filePath }) => [jobId, filePath]).sort(), [
      ["theme-2", themes[0]],
      ["theme-6", themes[1]],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("album assignment pairs each track of a two-disc download with its own disc", async () => {
  const root = await mkdtemp(join(tmpdir(), "aurral-album-discs-"));
  try {
    const tracklist: [number, number, string][] = [
      [1, 1, "Bomb"],
      [1, 2, "Swim"],
      [2, 1, "Bomb"],
      [2, 2, "Little Things"],
    ];
    const paths = tracklist.map(([disc, position, title]) =>
      join(root, `CD${disc}`, `0${position} ${title}.flac`),
    );
    for (const filePath of paths) {
      await mkdir(dirname(filePath), { recursive: true });
      await audioFixture(filePath);
    }
    const parsed = new Map(
      paths.map((filePath, index) => [
        filePath,
        fileTags(
          requireFixture(tracklist[index])[2],
          requireFixture(tracklist[index])[1],
          100 + index,
        ),
      ]),
    );
    const manifest = pinned(
      "two-disc",
      tracklist.map(([discNumber, trackNumber, title], index) => ({
        title,
        trackNumber,
        discNumber,
        durationMs: (100 + index) * 1000,
      })),
    );
    const jobs = tracklist.map(([discNumber, trackNumber, trackName], index) => ({
      id: `job-${index}`,
      trackName,
      artistName: "The Band",
      albumName: "Album",
      durationMs: (100 + index) * 1000,
      trackNumber,
      discNumber,
    }));
    const assign = async (filePaths: string[]) =>
      (
        await assignDownloadedAlbumFiles({
          jobs: jobs.toReversed(),
          filePaths: filePaths.toReversed(),
          source: "usenet",
          manifest,
          parseAudio: async (filePath) => {
            const tags = parsed.get(filePath);
            assert.ok(tags);
            return tags;
          },
        })
      ).accepted
        .map(({ jobId, filePath, discNumber, trackNumber }) => [
          jobId,
          filePath,
          discNumber,
          trackNumber,
        ])
        .sort();
    assert.deepEqual(
      await assign(paths),
      jobs.map(({ id, discNumber, trackNumber }, index) => [
        id,
        paths[index],
        discNumber,
        trackNumber,
      ]),
    );

    const running = tracklist.map(([, , title], index) =>
      join(root, `0${index + 1} ${title}.flac`),
    );
    for (const [index, filePath] of running.entries()) {
      await audioFixture(filePath);
      parsed.set(filePath, fileTags(requireFixture(tracklist[index])[2], index + 1, 100 + index));
    }
    assert.deepEqual(
      await assign(running),
      jobs.map(({ id, discNumber, trackNumber }, index) => [
        id,
        running[index],
        discNumber,
        trackNumber,
      ]),
    );

    const lp4 = {
      ...pinned(
        "lp4",
        ["Bilar", "Neckbrace"].map((title, index) => ({
          title,
          trackNumber: index + 1,
          durationMs: (100 + index) * 1000,
        })),
      ),
      title: "LP4",
    };
    const named = lp4.tracks.map(({ title, trackNumber }) =>
      join(root, "LP4", `0${trackNumber} ${title}.flac`),
    );
    await mkdir(join(root, "LP4"));
    for (const [index, filePath] of named.entries()) {
      await audioFixture(filePath);
      parsed.set(
        filePath,
        fileTags(requireFixture(lp4.tracks[index]).title, index + 1, 100 + index, { album: "LP4" }),
      );
    }
    const lp4Jobs = lp4.tracks.map(({ title, trackNumber, durationMs }) => ({
      id: title,
      trackName: title,
      artistName: "The Band",
      albumName: "LP4",
      durationMs,
      trackNumber,
      discNumber: 1,
    }));
    const placed = await assignDownloadedAlbumFiles({
      jobs: lp4Jobs,
      filePaths: named,
      source: "soulseek",
      manifest: lp4,
      parseAudio: async (filePath) => {
        const tags = parsed.get(filePath);
        assert.ok(tags);
        return tags;
      },
    });
    assert.deepEqual(
      placed.accepted.map(({ jobId, filePath, discNumber }) => [jobId, filePath, discNumber]),
      [
        ["Bilar", named[0], 1],
        ["Neckbrace", named[1], 1],
      ],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("album assignment accepts a file tagged with a recording ID MusicBrainz merged away", async () => {
  const root = await mkdtemp(join(tmpdir(), "aurral-album-merged-"));
  try {
    const paths = ["01 First.flac", "02 Second.flac"].map((name) => join(root, name));
    for (const filePath of paths) await audioFixture(filePath);
    const first = "11111111-1111-4111-8111-111111111111";
    const second = "22222222-2222-4222-8222-222222222222";
    const mergedSecond = "33333333-3333-4333-8333-333333333333";
    const tags = (title: string, no: number, mbid: string) =>
      fileTags(title, no, 200, { mbRecordingId: mbid });
    const parsed = new Map([
      [paths[0], tags("First", 1, first)],
      [paths[1], tags("Second", 2, mergedSecond)],
    ]);
    const jobs = [
      {
        id: "first",
        trackName: "First",
        artistName: "The Band",
        albumName: "Album",
        durationMs: 200000,
        trackNumber: 1,
        trackMbid: first,
      },
      {
        id: "second",
        trackName: "Second",
        artistName: "The Band",
        albumName: "Album",
        durationMs: 200000,
        trackNumber: 2,
        trackMbid: second,
      },
    ];
    const manifest = pinned("release", [
      { title: "First", trackNumber: 1, durationMs: 200000, recordingMbid: first },
      {
        title: "Second",
        trackNumber: 2,
        durationMs: 200000,
        recordingMbid: second,
        recordingMbidAliases: [mergedSecond],
      },
    ]);
    const result = await assignDownloadedAlbumFiles({
      jobs,
      filePaths: paths,
      source: "soulseek",
      manifest,
      parseAudio: async (filePath) => {
        const tags = parsed.get(filePath);
        assert.ok(tags);
        return tags;
      },
    });
    assert.deepEqual(
      result.accepted.map(({ jobId }) => jobId),
      ["first", "second"],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("album assignment accepts files whose ISRC names the requested recordings", async () => {
  const root = await mkdtemp(join(tmpdir(), "aurral-album-isrc-"));
  try {
    const paths = ["01 Wrong.flac", "02 Also Wrong.flac"].map((name) => join(root, name));
    for (const filePath of paths) await audioFixture(filePath);
    const first = "11111111-1111-4111-8111-111111111111";
    const second = "22222222-2222-4222-8222-222222222222";
    const parsed = new Map([
      [paths[0], fileTags("Wrong", 1, 200, { isrcs: ["XXABC2600001"] })],
      [paths[1], fileTags("Also Wrong", 2, 200, { isrcs: ["XXABC2600002"] })],
    ]);
    const jobs = [
      {
        id: "first",
        trackName: "First",
        artistName: "The Band",
        albumName: "Album",
        durationMs: 200000,
        trackNumber: 1,
        trackMbid: first,
      },
      {
        id: "second",
        trackName: "Second",
        artistName: "The Band",
        albumName: "Album",
        durationMs: 200000,
        trackNumber: 2,
        trackMbid: second,
      },
    ];
    const manifest = pinned("release", [
      { title: "First", trackNumber: 1, durationMs: 200000, recordingMbid: first },
      { title: "Second", trackNumber: 2, durationMs: 200000, recordingMbid: second },
    ]);
    const assign = () =>
      assignDownloadedAlbumFiles({
        jobs,
        filePaths: paths,
        source: "soulseek",
        manifest,
        parseAudio: async (filePath) => {
          const tags = parsed.get(filePath);
          assert.ok(tags);
          return tags;
        },
      });
    vi.mocked(lookupIds).mockResolvedValue(
      new Map([
        ["isrc:XXABC2600001", { trackMbid: first, albumMbid: null, artistMbid: null }],
        ["isrc:XXABC2600002", { trackMbid: second, albumMbid: null, artistMbid: null }],
      ]),
    );
    const result = await assign();
    assert.deepEqual(
      result.accepted.map(({ jobId }) => jobId),
      ["first", "second"],
    );
    assert.equal(vi.mocked(lookupIds).mock.calls.length, 1);
    vi.mocked(lookupIds).mockResolvedValue(new Map());
    const fallback = await assign();
    assert.deepEqual([...fallback.accepted], []);
    assert.deepEqual(
      fallback.rejected.map(({ jobId }) => jobId),
      ["first", "second"],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a partial-album download accepts matched wanted tracks when an unrequested track is missing (#2482)", async () => {
  const root = await mkdtemp(join(tmpdir(), "aurral-partial-album-"));
  try {
    const paths = ["01 Ain't Wastin' Time No More.flac", "02 Blue Sky.flac"].map((name) =>
      join(root, name),
    );
    for (const filePath of paths) await audioFixture(filePath);
    const manifest = pinned("eat-a-peach-release", [
      { title: "Ain't Wastin' Time No More", trackNumber: 1, durationMs: 220000 },
      { title: "Blue Sky", trackNumber: 2, durationMs: 311000 },
      { title: "Mountain Jam", trackNumber: 3, durationMs: 2018000 },
    ]);
    const jobs = [
      {
        id: "wanted-blue-sky",
        artistName: "The Band",
        albumName: "Album",
        trackName: "Blue Sky",
        durationMs: 311000,
        trackNumber: 2,
        discNumber: 1,
        albumTrackTitles: manifest.tracks.map((track) => track.title),
      },
    ];
    const parsed = new Map([
      [paths[0]!, fileTags("Ain't Wastin' Time No More", 1, 220)],
      [paths[1]!, fileTags("Blue Sky", 2, 311)],
    ]);
    const result = await assignDownloadedAlbumFiles({
      jobs,
      filePaths: paths,
      source: "qbittorrent",
      manifest,
      parseAudio: async (filePath) => {
        const tags = parsed.get(filePath);
        assert.ok(tags);
        return tags;
      },
    });
    assert.deepEqual(
      result.accepted.map(({ jobId, filePath }) => [jobId, filePath]),
      [["wanted-blue-sky", paths[1]]],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function assignTenTrackSubset(
  fileCount: number,
  {
    extraFiles = [],
    manualSelection = false,
  }: { extraFiles?: IAudioMetadata[]; manualSelection?: boolean } = {},
) {
  const titles = Array.from({ length: 10 }, (_, index) => `Welle ${index + 1}`);
  const root = await mkdtemp(join(tmpdir(), "aurral-album-subset-"));
  const paths = [
    ...titles.slice(0, fileCount).map((title, index) => join(root, `0${index} ${title}.flac`)),
    ...extraFiles.map((_, index) => join(root, `extra ${index}.flac`)),
  ];
  for (const filePath of paths) await audioFixture(filePath);
  const manifest = pinned("lighthouse-release", [
    ...titles.map((title, index) => ({
      title,
      trackNumber: index + 1,
      durationMs: 200000 + index * 1000,
    })),
  ]);
  const jobs = titles.map((title, index) => ({
    id: `wanted-${index + 1}`,
    artistName: "The Band",
    albumName: "Album",
    trackName: title,
    durationMs: 200000 + index * 1000,
    trackNumber: index + 1,
    discNumber: 1,
    albumTrackTitles: titles,
  }));
  const tags = [
    ...titles.slice(0, fileCount).map((title, index) => fileTags(title, index + 1, 200 + index)),
    ...extraFiles,
  ];
  const parsed = new Map(paths.map((filePath, index) => [filePath, tags[index]!]));
  try {
    return await assignDownloadedAlbumFiles({
      jobs,
      filePaths: paths,
      source: "usenet",
      manifest,
      manualSelection,
      parseAudio: async (filePath) => {
        const tags = parsed.get(filePath);
        assert.ok(tags);
        return tags;
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const wantedJobIds = (count: number) =>
  Array.from({ length: count }, (_, index) => `wanted-${index + 1}`);

test("a manually picked album download that lacks requested tracks imports the tracks it has", async () => {
  const cases = [
    { name: "9 of 10 tracks", fileCount: 9, extraFiles: [] },
    { name: "2 of 10 tracks", fileCount: 2, extraFiles: [] },
    {
      name: "9 of 10 tracks and a song of another album",
      fileCount: 9,
      extraFiles: [fileTags("Leuchtfeuer", 10, 245)],
    },
  ];
  for (const { name, fileCount, extraFiles } of cases) {
    const result = await assignTenTrackSubset(fileCount, { extraFiles, manualSelection: true });
    assert.deepEqual(
      result.accepted.map(({ jobId }) => jobId),
      wantedJobIds(fileCount),
      name,
    );
    assert.deepEqual(result.rejected, [], name);
  }
});

test("an album download that lacks a requested track is rejected as missing-tracks when it was not picked manually, or pairs a single track", async () => {
  const cases = [
    { name: "automatic, 9 of 10 tracks", fileCount: 9, manualSelection: false },
    { name: "automatic, 2 of 10 tracks", fileCount: 2, manualSelection: false },
    { name: "manual, 1 of 10 tracks", fileCount: 1, manualSelection: true },
  ];
  for (const { name, fileCount, manualSelection } of cases) {
    const result = await assignTenTrackSubset(fileCount, { manualSelection });
    assert.deepEqual(result.accepted, [], name);
    assert.deepEqual(
      new Set(result.rejected.map(({ reason }) => reason)),
      new Set(["missing-tracks"]),
      name,
    );
    assert.equal(result.rejected.length, 10, name);
  }
});
