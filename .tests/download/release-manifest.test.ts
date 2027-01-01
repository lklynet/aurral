import { audioMetadata } from "./fixtures.ts";
import type { IAudioMetadata } from "music-metadata";
import type { DownloadTrackInput } from "../../backend/services/downloadJobs/downloadTracker.ts";
import type { ReleaseManifest } from "../../backend/services/releaseManifest.ts";
import { afterAll, test, type TestContext } from "vite-plus/test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { serveGroups } from "../helpers/releaseFixture.ts";
import { requireFixture } from "../playlists/fixtures.ts";

import {
  buildAlbumSearchTiers,
  buildTrackSearchTiers,
} from "../../backend/services/downloadJobs/trackSearchQueries.ts";

const audioFixture = async (filePath: string) => {
  await writeFile(filePath, "");
  await truncate(filePath, 40000000);
};

const [
  isolatedState,
  { toReleaseManifest, mapRequest, trackRequestFor: findTrackRequest },
  {
    resolveReleaseManifest,
    readReleaseManifest,
    chooseLibraryRelease,
    albumEditions,
    editionOf,
    libraryRelease,
    chooseAlbumEdition,
  },
  { getAlbumByMbid },
  libraryStore,
  { buildTrackRequest },
  { buildSourceCandidates },
  { validateDownloadedTrackFile, selectVerifiedDownloadedFile },
  { judgeRelease },
  { assignDownloadedAlbumFiles },
] = await setupIsolatedBackend(
  "release-manifest",
  () => import("../../backend/services/releaseManifest.ts"),
  () => import("../../backend/services/releaseResolver.ts"),
  () => import("../../backend/services/providers/metadataProvider.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/trackMatching/trackIdentity.ts"),
  () => import("../../backend/services/trackMatching/sourceSearch.ts"),
  () => import("../../backend/services/trackMatching/postDownloadValidator.ts"),
  () => import("../../backend/services/trackMatching/releaseJudge.ts"),
  () => import("../../backend/services/albumReleaseAssignment.ts"),
);

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});

const GROUP = "a1a1a1a1-0000-4000-8000-000000000001";
const track = (
  title: string,
  recordingId: string,
  trackPosition: number,
  durationMs: number,
  extra: {
    oldRecordingIds?: string[];
    artistId?: string;
    mediumNumber?: number;
  } = {},
) => ({
  id: `${recordingId}-track`,
  title,
  recordingId,
  trackPosition,
  mediumNumber: 1,
  durationMs,
  artistId: "band",
  oldRecordingIds: [],
  ...extra,
});
const releases = {
  "std-a": [
    track("Opener", "rec-1", 1, 200000, { oldRecordingIds: ["rec-1-old"] }),
    track("Middle", "rec-2", 2, 210000),
    track("Closer", "rec-3", 3, 220000),
  ],
  "std-b": [
    track("Opener", "rec-1", 1, 202000),
    track("Middle", "rec-2", 2, 212000),
    track("Closer", "rec-3", 3, 222000),
  ],
  deluxe: [
    track("Opener", "rec-1", 1, 201000),
    track("Middle", "rec-2", 2, 211000),
    track("Closer", "rec-3", 3, 221000),
    track("Middle (Acoustic)", "rec-2a", 4, 190000),
    track("Bonus", "rec-b", 5, 180000, { artistId: "guest" }),
  ],
};
const group = {
  id: GROUP,
  title: "The Album",
  secondaryTypes: ["Live"],
  artistId: "band",
  artists: [
    { id: "band", name: "The Band", aliases: ["Band"] },
    { id: "guest", name: "Guest Singer" },
  ],
  releases: [
    ...Object.entries(releases).map(([id, tracks]) => ({
      id,
      title: "The Album",
      status: "Official",
      tracks,
    })),
    {
      id: "truncated",
      title: "The Album",
      status: "Bootleg",
      trackCount: 12,
      tracks: releases["std-a"],
    },
  ],
};

const stubMetadata = (t: TestContext, groups: Parameters<typeof serveGroups>[1] = [group]) =>
  serveGroups(t, groups);

let albumCount = 0;
function libraryAlbum(metadata: {
  requestedRelease: string | null;
  edition: string;
  trackList?: { release: string };
}) {
  albumCount += 1;
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: `mbid:band-${albumCount}`,
    mbid: `band-${albumCount}`,
    name: "The Band",
  });
  libraryStore.upsertLibraryAlbum({
    identityKey: `release-group:${GROUP}`,
    mbid: GROUP,
    releaseGroupMbid: GROUP,
    artistId: artist.id,
    title: "The Album",
    metadata,
  });
}

const job = (
  trackName: string,
  trackMbid: string,
  extra: Partial<DownloadTrackInput & { playlistId: string; playlistType: string }> = {},
) => ({
  id: trackName,
  artistName: "The Band",
  trackName,
  albumName: "The Album",
  albumMbid: GROUP,
  trackMbid,
  ...extra,
});
function trackRequestFor(...args: Parameters<typeof findTrackRequest>) {
  const request = findTrackRequest(...args);
  assert.ok(request, "Expected the track to be on the release");
  return request;
}

const titles = (manifest: ReleaseManifest | null) => manifest?.tracks.map((entry) => entry.title);

// A downloaded album on disk: each file at its path under the folder, read
// with its title, place, and length.
async function downloadedAlbum(
  t: import("vite-plus/test").TestContext,
  folder: string,
  files: {
    title: string;
    trackNumber: number | null;
    discNumber: number;
    durationMs: number | null;
    path: string;
  }[],
) {
  const root = await mkdtemp(join(tmpdir(), "aurral-release-manifest-"));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const parsed = new Map<string, IAudioMetadata>();
  for (const file of files) {
    const filePath = join(root, folder, file.path);
    await mkdir(dirname(filePath), { recursive: true });
    await audioFixture(filePath);
    assert.ok(file.durationMs != null);
    parsed.set(
      filePath,
      audioMetadata({
        common: {
          title: file.title,
          artist: "The Band",
          trackNumber: file.trackNumber ?? undefined,
          discNumber: file.discNumber || 1,
        },
        format: {
          duration: file.durationMs / 1000,
          container: "FLAC",
          lossless: true,
          sampleRate: 44100,
          bitsPerSample: 16,
        },
      }),
    );
  }
  return {
    filePaths: [...parsed.keys()],
    parseAudio: async (filePath: string) => {
      const tags = parsed.get(filePath);
      assert.ok(tags);
      return tags;
    },
  };
}

const imported = async (
  t: TestContext,
  manifest: ReleaseManifest | null,
  jobs: Parameters<typeof assignDownloadedAlbumFiles>[0]["jobs"],
  folder: string,
  files: Parameters<typeof downloadedAlbum>[2],
) => {
  assert.ok(manifest != null);
  const album = await downloadedAlbum(t, folder, files);
  const result = await assignDownloadedAlbumFiles({
    jobs,
    source: "usenet",
    manifest,
    ...album,
  });
  return result.accepted.map((entry) => entry.jobId);
};

test("a request takes the commonest edition's whole tracklist, with the lengths that release lists", async (t) => {
  await stubMetadata(t);
  const manifest = await resolveReleaseManifest(job("Middle", "rec-2"));
  assert.ok(manifest != null);
  assert.equal(manifest.releaseMbid, "std-a");
  assert.equal(manifest.releaseGroupMbid, GROUP);
  assert.deepEqual(titles(manifest), ["Opener", "Middle", "Closer"]);
  assert.deepEqual(
    manifest.tracks.map((entry) => entry.durationMs),
    [200000, 210000, 220000],
  );
  assert.deepEqual(manifest.tracks[0]?.recordingMbidAliases, ["rec-1-old"]);
  assert.deepEqual(manifest.tracks[0]?.artists, ["The Band"]);
  assert.equal(manifest.compilation, false);
  assert.deepEqual(manifest.secondaryTypes, ["Live"]);
});

test("a deluxe edition pressed as often as the standard one is not the standard edition", async (t) => {
  const tied = "a1a1a1a1-0000-4000-8000-000000000005";
  const pressing = (id: string, tracks: (typeof releases)[keyof typeof releases]) => ({
    id,
    title: "Tied",
    status: "Official",
    tracks,
  });
  await stubMetadata(t, [
    {
      ...group,
      id: tied,
      title: "Tied",
      releases: [
        pressing("std-a", releases["std-a"]),
        pressing("std-b", releases["std-b"]),
        pressing("deluxe", releases.deluxe),
        pressing("deluxe-b", releases.deluxe),
      ],
    },
  ]);
  const manifest = await resolveReleaseManifest(job("Middle", "rec-2", { albumMbid: tied }));
  assert.equal(manifest?.releaseMbid, "std-a");
});

test("a pressing without a length takes the midpoint of its pressings' lengths", async (t) => {
  const pressed = "a1a1a1a1-0000-4000-8000-000000000002";
  const names = ["Alpha", "Beta", "Gamma"];
  const pressing = (id: string, lengths: number[]) => ({
    id,
    title: "Pressed",
    status: "Official",
    tracks: names.map((name, index) =>
      track(name, `pressed-${index + 1}`, index + 1, requireFixture(lengths[index])),
    ),
  });
  await serveGroups(t, [
    {
      id: pressed,
      title: "Pressed",
      artistId: "band",
      artists: [{ id: "band", name: "The Band" }],
      releases: [
        pressing("original", [200000, 210000, 220000]),
        pressing("remaster", [206000, 216000, 226000]),
        pressing("vinyl", [0, 212000, 0]),
      ],
    },
  ]);
  const vinyl = await resolveReleaseManifest({
    ...job("Alpha", "pressed-1"),
    albumMbid: pressed,
    albumName: "Pressed",
    releaseMbid: "vinyl",
  });
  assert.ok(vinyl != null);
  assert.deepEqual(
    vinyl.tracks.map((entry) => entry.durationMs),
    [203000, 212000, 223000],
  );
});

test("a rip of another official pressing of the same recordings in the same running order matches the pinned one", async (t) => {
  const pressed = "a1a1a1a1-0000-4000-8000-000000000003";
  const names = ["First Song", "Second Song", "Third Song"];
  const pressing = (
    id: string,
    lengths: number[],
    {
      status = "Official",
      order = names,
      recording = "old",
      merged = false,
    }: {
      status?: string;
      order?: string[];
      recording?: string;
      merged?: boolean;
    } = {},
  ) => ({
    id,
    title: "Old Album",
    status,
    tracks: order.map((name, index) =>
      track(
        name,
        `${recording}-${names.indexOf(name) + 1}`,
        index + 1,
        requireFixture(lengths[index]),
        merged ? { oldRecordingIds: [`old-${names.indexOf(name) + 1}`] } : {},
      ),
    ),
  });
  const sleeve = [203000, 207000, 224000];
  const cd = [200100, 210200, 220300];
  const remastered = [185000, 190000, 195000];
  const rerecorded = [290000, 300000, 310000];
  await serveGroups(t, [
    {
      id: pressed,
      title: "Old Album",
      artistId: "band",
      artists: [{ id: "band", name: "The Band" }],
      releases: [
        pressing("vinyl", sleeve),
        pressing("cd", cd),
        pressing("cd-again", cd),
        pressing("promo", [230000, 240000, 250000], {
          status: "Promotion",
        }),
        pressing("reordered", [260000, 270000, 280000], {
          order: [requireFixture(names[1]), requireFixture(names[0]), requireFixture(names[2])],
        }),
        pressing("remastered", remastered, {
          recording: "merged",
          merged: true,
        }),
        pressing("rerecorded", rerecorded, { recording: "new" }),
        pressing("unlisted", [0, 210200, 0]),
        pressing("lone", [0, 0, 0], { recording: "lone" }),
      ],
    },
  ]);
  const pinned = (releaseMbid: string, recording: string = "old-1") =>
    resolveReleaseManifest({
      ...job("First Song", recording),
      albumMbid: pressed,
      albumName: "Old Album",
      releaseMbid,
    });
  const rip = (lengths: number[]) => ({
    artistLabel: "The Band",
    albumLabel: "The Band - Old Album",
    files: names.map((title, index) => ({
      title,
      artists: ["The Band"],
      durationMs: lengths[index] ?? null,
      trackNumber: index + 1,
      discNumber: 1,
      filename: `0${index + 1} - ${title}.flac`,
    })),
  });

  const vinyl = await pinned("vinyl");
  assert.ok(vinyl != null);
  assert.deepEqual(
    vinyl.tracks.map((entry) => entry.durationMs),
    sleeve,
  );
  assert.deepEqual(
    (await pinned("unlisted"))!.tracks.map((entry) => entry.durationMs),
    [200100, 210200, 220300],
  );
  assert.deepEqual(
    (await pinned("lone", "lone-1"))!.tracks.map((entry) => entry.durationMs),
    [null, null, null],
  );
  assert.equal(judgeRelease(vinyl, rip(cd)).kind, "exact");
  assert.equal(judgeRelease(vinyl, rip(sleeve)).kind, "exact");
  assert.equal(judgeRelease((await pinned("cd"))!, rip(sleeve)).kind, "exact");
  assert.equal(judgeRelease(vinyl, rip(remastered)).kind, "exact");
  for (const lengths of [
    [230000, 240000, 250000],
    [270000, 260000, 280000],
    cd.map((length) => length + 3000),
    rerecorded,
  ]) {
    assert.equal(judgeRelease(vinyl, rip(lengths)).kind, "rejected", String(lengths));
  }

  const jobs = names.map((name, index) => ({
    ...job(name, `old-${index + 1}`),
    id: `job-${index + 1}`,
    albumMbid: pressed,
    albumName: "Old Album",
    releaseMbid: "vinyl",
  }));
  assert.deepEqual(
    await imported(
      t,
      vinyl,
      jobs,
      "The Band - Old Album",
      rip(cd).files.map((file) => ({ ...file, path: file.filename })),
    ),
    jobs.map((entry) => entry.id),
  );

  const offered = async (durationMs: number) =>
    requireFixture(
      (
        await buildSourceCandidates({
          source: "soulseek",
          request: trackRequestFor(
            {
              ...job("First Song", "old-1"),
              albumMbid: pressed,
            },
            vinyl,
          ),
          results: [
            {
              file: "The Band/Old Album/01 - First Song.flac",
              filename: "The Band/Old Album/01 - First Song.flac",
              durationMs,
            },
          ],
        })
      ).evaluations[0],
    ).decision;
  assert.equal(await offered(203000), "accept");
  assert.equal(await offered(200100), "accept");
  assert.notEqual(await offered(197000), "accept");
});

test("a pinned edition with a live disc imports from a folder naming that disc, and a standard pin does not", async (t) => {
  const expanded = "a1a1a1a1-0000-4000-8000-000000000004";
  const studio = ["First Song", "Second Song"];
  const live = studio.map((name) => `${name} (Live at the Paramount)`);
  const disc = (names: string[], mediumNumber: number, from: number) =>
    names.map((name, index) =>
      track(name, `big-${from + index}`, index + 1, 200000 + (from + index) * 10000, {
        mediumNumber,
      }),
    );
  await serveGroups(t, [
    {
      id: expanded,
      title: "Big Album",
      artistId: "band",
      artists: [{ id: "band", name: "The Band" }],
      releases: [
        {
          id: "standard",
          title: "Big Album",
          status: "Official",
          tracks: disc(studio, 1, 1),
        },
        {
          id: "deluxe",
          title: "Big Album",
          status: "Official",
          tracks: [...disc(studio, 1, 1), ...disc(live, 2, 3)],
        },
      ],
    },
  ]);
  const jobsFor = (releaseMbid: string) =>
    studio.map((name, index) => ({
      ...job(name, `big-${index + 1}`),
      id: `${releaseMbid}-${index + 1}`,
      albumMbid: expanded,
      albumName: "Big Album",
      releaseMbid,
    }));
  const files = (manifest: ReleaseManifest) =>
    manifest.tracks.map((entry) => ({
      title: entry.title,
      trackNumber: entry.trackNumber,
      discNumber: entry.discNumber,
      durationMs: entry.durationMs,
      path: `CD${entry.discNumber}/0${entry.trackNumber} ${entry.title}.flac`,
    }));
  const folder = "The Band - Big Album (Deluxe Edition) (Bonus Live Disc)";

  const deluxe = await resolveReleaseManifest(requireFixture(jobsFor("deluxe")[0]));
  assert.ok(deluxe != null);
  assert.equal(deluxe.releaseMbid, "deluxe");
  assert.deepEqual(await imported(t, deluxe, jobsFor("deluxe"), folder, files(deluxe)), [
    "deluxe-1",
    "deluxe-2",
  ]);
  const standard = await resolveReleaseManifest(requireFixture(jobsFor("standard")[0]));
  assert.ok(standard);
  assert.deepEqual(await imported(t, standard, jobsFor("standard"), folder, files(standard)), []);
  assert.deepEqual(
    await imported(
      t,
      standard,
      jobsFor("standard"),
      "The Band - Big Album (Deluxe Edition)",
      files(standard),
    ),
    ["standard-1", "standard-2"],
  );

  const liveAlbum = "The Band/The Band - Live in Paris (2004)/01 First Song.flac";
  const offered = await buildSourceCandidates({
    source: "soulseek",
    request: trackRequestFor(requireFixture(jobsFor("deluxe")[0]), deluxe),
    results: [{ file: liveAlbum, filename: liveAlbum, durationMs: 210000 }],
  });
  assert.equal(offered.evaluations[0]?.decision, "reject");
  const arena = await downloadedAlbum(t, "The Band - Live at the Arena (Live)", [
    {
      title: "Second Song",
      trackNumber: 7,
      discNumber: 1,
      durationMs: requireFixture(deluxe.tracks[1]).durationMs,
      path: "07 Second Song.flac",
    },
  ]);
  const downloaded = await selectVerifiedDownloadedFile({
    request: trackRequestFor(requireFixture(jobsFor("deluxe")[1]), deluxe),
    filePaths: arena.filePaths,
    source: "usenet",
    options: { parseFile: arena.parseAudio, release: deluxe },
  });
  assert.equal(downloaded.filePath, null);
});

test("a pinned edition without the track leaves the request unresolved", async (t) => {
  await stubMetadata(t);
  assert.equal(await resolveReleaseManifest(job("Bonus", "rec-b", { releaseMbid: "std-a" })), null);
  assert.equal(
    (await resolveReleaseManifest(job("Middle", "rec-2", { releaseMbid: "deluxe" })))!.releaseMbid,
    "deluxe",
  );
});

test("a pinned edition MusicBrainz no longer lists, or lists cut short, is chosen again", async (t) => {
  await stubMetadata(t);
  for (const releaseMbid of ["merged-away", "truncated"]) {
    assert.equal(
      (await resolveReleaseManifest(job("Opener", "rec-1", { releaseMbid })))!.releaseMbid,
      "std-a",
    );
  }
  libraryAlbum({ requestedRelease: "merged-away", edition: "standard" });
  const library = { playlistId: "library", playlistType: "library" };
  assert.equal(
    (await resolveReleaseManifest(job("Bonus", "rec-b", library)))!.releaseMbid,
    "deluxe",
  );
  libraryAlbum({ requestedRelease: "truncated", edition: "standard" });
  const pinned = await resolveReleaseManifest(
    job("Opener", "rec-1", { ...library, releaseMbid: "truncated" }),
  );
  assert.equal(pinned?.releaseMbid, "std-a");
  const { manifest } = await readReleaseManifest(GROUP, "std-a");
  assert.equal(manifest?.groupReleaseMbids?.includes("truncated"), false);
});

test("an edition that lists only part of its tracks is never the one an album asks for", async (t) => {
  const cutShort = "a1a1a1a1-0000-4000-8000-000000000006";
  await stubMetadata(t, [
    {
      ...group,
      id: cutShort,
      releases: [
        {
          id: "cut",
          title: "The Album",
          status: "Official",
          trackCount: 4,
          tracks: releases["std-a"],
        },
        {
          id: "std-b",
          title: "The Album",
          status: "Official",
          tracks: releases["std-b"],
        },
      ],
    },
  ]);
  assert.equal(chooseLibraryRelease(await getAlbumByMbid(cutShort))?.id, "std-b");
});

test("a Library album's requested edition is its jobs' edition even after its files list another", async (t) => {
  await stubMetadata(t);
  libraryAlbum({
    requestedRelease: "deluxe",
    edition: "standard",
    trackList: { release: "std-b" },
  });
  const library = { playlistId: "library", playlistType: "library" };
  assert.equal(
    (await resolveReleaseManifest(job("Middle", "rec-2", library)))!.releaseMbid,
    "deluxe",
  );

  libraryAlbum({ requestedRelease: "std-b", edition: "standard" });
  assert.equal(await resolveReleaseManifest(job("Bonus", "rec-b", library)), null);
  assert.equal((await resolveReleaseManifest(job("Bonus", "rec-b")))!.releaseMbid, "deluxe");
  assert.equal((await resolveReleaseManifest(job("Opener", "rec-1")))!.releaseMbid, "std-b");
});

test("a Library album that wants the expanded edition asks for it without a stored release", async (t) => {
  await stubMetadata(t);
  libraryAlbum({
    requestedRelease: null,
    edition: "expanded",
    trackList: { release: "std-b" },
  });
  const manifest = await resolveReleaseManifest(job("Opener", "rec-1", { playlistId: "library" }));
  assert.ok(manifest != null);
  assert.equal(manifest.releaseMbid, "deluxe");
});

test("an album's editions are its whole tracklists, the standard first, named by their releases, with the Library's among them", async (t) => {
  const pressing = (id: string, title: string, date: string, tracks: unknown[]) => ({
    id,
    title,
    status: "Official",
    releaseDate: date,
    tracks,
  });
  await stubMetadata(t, [
    {
      ...group,
      releases: [
        pressing("deluxe", "The Album (Deluxe Edition)", "2016-01-01", releases.deluxe),
        pressing("std-b", "The Album", "2009-01-01", releases["std-b"]),
        pressing("std-a", "The Album", "2008-01-01", releases["std-a"]),
        pressing("reissue", "The Album", "2012-01-01", releases.deluxe.slice(0, 4)),
        {
          ...pressing("truncated", "The Album", "", releases.deluxe),
          trackCount: 9,
        },
      ],
    },
  ]);
  const album = await getAlbumByMbid(GROUP);
  const editions = albumEditions(album);
  assert.deepEqual(
    editions.map(({ id, name, trackCount }) => [id, name, trackCount]),
    [
      ["std-b", "Standard", 3],
      ["reissue", "Alternate edition", 4],
      ["deluxe", "Deluxe Edition", 5],
    ],
  );

  libraryAlbum({
    requestedRelease: null,
    edition: "standard",
    trackList: { release: "deluxe" },
  });
  assert.equal(editionOf(editions, libraryRelease(album))?.id, "deluxe");
  assert.equal(chooseAlbumEdition(album, "reissue")?.id, "reissue");
  assert.equal(chooseAlbumEdition(album, "truncated")?.id, "deluxe");
});

test("editions collapse identical recording orders, prefer readable digital or CD pressings, and ignore punctuation-only edition suffixes", async (t) => {
  const repented = "a1a1a1a1-0000-4000-8000-000000000009";
  const vinylTracks = [
    track("Pray for Plagues", "rep-1", 1, 261000),
    track("Tell Slater Not to Wash His D**k", "rep-2", 2, 219000),
    track("⠋⠕⠗ ⠎⠞⠑⠧⠊⠑ ⠺⠕⠝⠙⠑⠗⠎ ⠑⠽⠑⠎ ⠕⠝⠇⠽", "rep-3", 3, 268000),
  ];
  const digitalTracks = [
    track("Pray for Plagues (2026 Repented)", "rep-1", 1, 261000),
    track("Tell Slater Not to Wash His Dick (2026 Repented)", "rep-2", 2, 219000),
    track("For Stevie Wonder's Eyes Only (Braille) (2026 Repented)", "rep-3", 3, 268000),
  ];
  const cdTracks = [
    track("Pray for Plagues (2026 Repented)", "rep-1", 1, 261000),
    track("Tell Slater Not to Wash His D**k (2026 Repented)", "rep-2", 2, 219000),
    track("For Stevie Wonder's Eyes Only (Braille) (2026 Repented)", "rep-3", 3, 268000),
  ];
  const bonusTracks = [...digitalTracks, track("Bonus", "rep-4", 4, 180000)];
  const dlxTracks = [...bonusTracks, track("Extra", "rep-5", 5, 190000)];
  await serveGroups(t, [
    {
      id: repented,
      title: "Count Your Blessings | Repented",
      artistId: "band",
      artists: [{ id: "band", name: "The Band" }],
      releases: [
        {
          id: "vinyl-braille",
          title: "Count Your Blessings | Repented.",
          status: "Official",
          releaseDate: "2026-07-10",
          disambiguation: "coke bottle green",
          media: [{ format: '12" Vinyl', name: "", position: 1 }],
          tracks: vinylTracks,
        },
        {
          id: "digital-clean",
          title: "Count Your Blessings | Repented",
          status: "Official",
          releaseDate: "2026-07-10",
          disambiguation: "",
          media: [{ format: "Digital Media", name: "", position: 1 }],
          tracks: digitalTracks,
        },
        {
          id: "cd-censored",
          title: "Count Your Blessings | Repented.",
          status: "Official",
          releaseDate: "2026-09-04",
          disambiguation: "",
          media: [{ format: "CD", name: "", position: 1 }],
          tracks: cdTracks,
        },
        {
          id: "bonus-period",
          title: "Count Your Blessings | Repented.",
          status: "Official",
          releaseDate: "2026-09-10",
          disambiguation: "",
          media: [{ format: "CD", name: "", position: 1 }],
          tracks: bonusTracks,
        },
        {
          id: "dlx-abbrev",
          title: "Count Your Blessings | Repented (D.L.X.)",
          status: "Official",
          releaseDate: "2026-10-01",
          disambiguation: "",
          media: [{ format: "Digital Media", name: "", position: 1 }],
          tracks: dlxTracks,
        },
      ],
    },
  ]);
  const album = await getAlbumByMbid(repented);
  const editions = albumEditions(album);
  assert.deepEqual(
    editions.map(({ id, name, trackCount }) => [id, name, trackCount]),
    [
      ["digital-clean", "Standard", 3],
      ["bonus-period", "Alternate edition", 4],
      ["dlx-abbrev", "D.L.X.", 5],
    ],
  );
  assert.equal(chooseLibraryRelease(album)?.id, "digital-clean");

  const pinnedVinyl = album.releases.find((entry) => entry.id === "vinyl-braille")!;
  const withPinnedVinyl = albumEditions(album, pinnedVinyl);
  assert.deepEqual(
    withPinnedVinyl.map(({ id, name }) => [id, name]),
    [
      ["digital-clean", "Standard"],
      ["vinyl-braille", "Coke bottle green"],
      ["bonus-period", "Alternate edition"],
      ["dlx-abbrev", "D.L.X."],
    ],
  );
  assert.equal(editionOf(withPinnedVinyl, pinnedVinyl)?.id, "vinyl-braille");
});

test("editions include pseudo-releases separately from official pressings without changing the standard release", async (t) => {
  const nonLatinGroup = "a1a1a1a1-0000-4000-8000-000000000010";
  const jpTracks = [
    track("ワンルームサバイバル", "jp-rec-1", 1, 210000),
    track("ぴぽぴぽ", "jp-rec-2", 2, 195000),
  ];
  const enTracks = [
    track("One-Room Survival", "jp-rec-1", 1, 210000),
    track("Pipo Pipo", "jp-rec-2", 2, 195000),
  ];
  const romajiTracks = [
    track("Wan Ruumu Sabaibaru", "jp-rec-1", 1, 210000),
    track("Pipo Pipo", "jp-rec-2", 2, 195000),
  ];
  await serveGroups(t, [
    {
      id: nonLatinGroup,
      title: "ワンルームサバイバル",
      artistId: "band",
      artists: [{ id: "band", name: "Serani Poji" }],
      releases: [
        {
          id: "jp-official",
          title: "ワンルームサバイバル",
          status: "Official",
          releaseDate: "2002-11-21",
          disambiguation: "",
          media: [{ format: "CD", name: "", position: 1 }],
          tracks: jpTracks,
        },
        {
          id: "en-pseudo",
          title: "One-Room Survival",
          status: "Pseudo-Release",
          releaseDate: "2002-11-21",
          disambiguation: "",
          media: [{ format: "Digital Media", name: "", position: 1 }],
          tracks: enTracks,
        },
        {
          id: "romaji-pseudo",
          title: "ワンルームサバイバル",
          status: "Pseudo-Release",
          releaseDate: "2002-11-22",
          disambiguation: "romaji",
          media: [{ format: "Digital Media", name: "", position: 1 }],
          tracks: romajiTracks,
        },
        {
          id: "same-title-pseudo",
          title: "ワンルームサバイバル",
          status: "Pseudo-Release",
          releaseDate: "2002-11-23",
          disambiguation: "",
          media: [{ format: "Digital Media", name: "", position: 1 }],
          tracks: enTracks,
        },
      ],
    },
  ]);

  const album = await getAlbumByMbid(nonLatinGroup);
  const editions = albumEditions(album);
  assert.deepEqual(
    editions.map(({ id, name, trackCount }) => [id, name, trackCount]),
    [
      ["jp-official", "Standard", 2],
      ["en-pseudo", "One-Room Survival (Pseudo-Release)", 2],
      ["romaji-pseudo", "Romaji (Pseudo-Release)", 2],
      ["same-title-pseudo", "Pseudo-Release", 2],
    ],
  );
  assert.equal(chooseLibraryRelease(album)?.id, "jp-official");
  assert.equal(chooseAlbumEdition(album, "en-pseudo")?.id, "en-pseudo");

  const jpOfficial = album.releases.find((entry) => entry.id === "jp-official")!;
  const enPseudo = album.releases.find((entry) => entry.id === "en-pseudo")!;
  assert.equal(editionOf(editions, jpOfficial)?.id, "jp-official");
  assert.equal(editionOf(editions, enPseudo)?.id, "en-pseudo");
});

test("a release answers to its original names, so files in either language match", () => {
  const manifest = toReleaseManifest(
    {
      id: GROUP,
      title: "First Love",
      nativeTitle: "初恋",
      artists: [{ id: "band", name: "Hikaru Utada", aliases: ["宇多田ヒカル"] }],
    },
    {
      id: "japanese-cd",
      title: "First Love",
      nativeTitle: "初恋",
      tracks: [
        { ...track("The Way", "way", 1, 210000), nativeTitle: "道" },
        track("Automatic", "automatic", 2, 210000),
      ],
    },
  );
  assert.deepEqual(manifest?.albumAliases, ["初恋"]);
  assert.deepEqual(
    manifest?.tracks.map((entry) => [entry.title, entry.titleAliases, entry.artistAliases]),
    [
      ["The Way", ["道"], ["宇多田ヒカル"]],
      ["Automatic", undefined, ["宇多田ヒカル"]],
    ],
  );
});

test("unavailable metadata leaves the request unresolved instead of guessing a tracklist from the jobs", async (t) => {
  await stubMetadata(t, []);
  assert.equal(
    await resolveReleaseManifest(
      job("Middle", "rec-2", {
        albumTrackTitles: ["Opener", "Middle", "Closer"],
        trackNumber: 2,
        durationMs: 210000,
      }),
    ),
    null,
  );
});

test("jobs map onto the edition by recording, then place and title, then a title it lists once", () => {
  const twoDiscs = toReleaseManifest(
    { id: GROUP, artists: [{ id: "band", name: "The Band" }] },
    {
      id: "two-discs",
      tracks: [
        {
          title: "Bomb",
          recordingId: "bomb",
          trackPosition: 1,
          mediumNumber: 1,
        },
        {
          title: "Swim",
          recordingId: "swim",
          trackPosition: 2,
          mediumNumber: 1,
          oldRecordingIds: ["swim-old"],
        },
        {
          title: "Bomb",
          recordingId: "bomb",
          trackPosition: 1,
          mediumNumber: 2,
        },
        {
          title: "Live Song (Live)",
          recordingId: "live",
          trackPosition: 2,
          mediumNumber: 2,
        },
        { title: "Untagged", trackPosition: 3, mediumNumber: 2 },
        {
          title: "Bomb (Avalon Remix)",
          recordingId: "remix",
          trackPosition: 4,
          mediumNumber: 2,
        },
      ],
    },
  );
  const { wanted, offManifest } = mapRequest(twoDiscs, [
    {
      id: "second-bomb",
      trackName: "Bomb",
      trackMbid: "bomb",
      trackNumber: 1,
      discNumber: 2,
    },
    {
      id: "first-bomb",
      trackName: "Bomb",
      trackMbid: "bomb",
      trackNumber: 1,
      discNumber: 1,
    },
    { id: "merged-swim", trackName: "Swim", trackMbid: "swim-old" },
    { id: "studio-title", trackName: "Live Song" },
    {
      id: "other-recording",
      trackName: "Live Song (Live)",
      trackMbid: "another-live",
      trackNumber: 2,
      discNumber: 2,
    },
    { id: "by-title", trackName: "Untagged" },
  ]);
  assert.deepEqual(
    [...wanted],
    [
      [0, "first-bomb"],
      [1, "merged-swim"],
      [2, "second-bomb"],
      [4, "by-title"],
    ],
  );
  assert.deepEqual(offManifest.toSorted(), ["other-recording", "studio-title"]);
  assert.deepEqual(mapRequest(twoDiscs, [{ id: "which-bomb", trackName: "Bomb" }]).offManifest, [
    "which-bomb",
  ]);
  const placed = (trackName: string, trackNumber = 1, discNumber = 1) => [
    ...mapRequest(twoDiscs, [
      {
        id: trackName,
        trackName,
        trackNumber,
        discNumber,
      },
    ]).wanted,
  ];
  assert.deepEqual(placed("Bomb"), [[0, "Bomb"]]);
  assert.deepEqual(placed("Bomb (Alternate Mix)"), []);
  assert.deepEqual(placed("Bomb (In Concert)"), []);
  assert.deepEqual(placed("Bomb (Dub Mix)"), []);
  assert.deepEqual(placed("Bomb (Avalon Remix)", 4, 2), [[5, "Bomb (Avalon Remix)"]]);
  assert.deepEqual(placed("Bomb (Laughing Buddha Remix)", 4, 2), []);
});

test("a track request names the whole edition and the track's place on it, whatever else is still wanted", async (t) => {
  await stubMetadata(t);
  const manifest = await resolveReleaseManifest(job("Bonus", "rec-b"));
  assert.ok(manifest != null);
  const request = trackRequestFor(
    job("Opener", "rec-1-old", {
      trackNumber: 7,
      durationMs: 1000,
      albumTrackTitles: ["Opener"],
      artistAliases: ["Band"],
    }),
    manifest,
  );
  assert.ok(request != null);
  assert.equal(request.releaseMbid, "deluxe");
  assert.equal(request.albumMbid, GROUP);
  assert.equal(request.trackMbid, "rec-1");
  assert.deepEqual(request.recordingMbidAliases, ["rec-1-old"]);
  assert.equal(request.trackNumber, 1);
  assert.equal(request.discNumber, 1);
  assert.equal(request.durationMs, 201000);
  assert.equal(request.albumTrackCount, 5);
  assert.deepEqual(request.albumTrackTitles, [
    "Opener",
    "Middle",
    "Closer",
    "Middle (Acoustic)",
    "Bonus",
  ]);
  assert.equal(buildTrackRequest(request).releaseMbid, "deluxe");
  assert.equal(findTrackRequest(job("Not On It", "rec-x"), manifest), null);
  const bonus = findTrackRequest(job("Bonus", "rec-b"), manifest);
  assert.ok(bonus != null);
  assert.deepEqual(bonus.artistAliases, ["Guest Singer"]);
});

test("a track search on a live release group takes the track's live copy and still refuses another version", async (t) => {
  await stubMetadata(t);
  const live = await resolveReleaseManifest(job("Closer", "rec-3"));
  assert.ok(live != null);
  const studio = { ...live, secondaryTypes: [] };
  const offered = async (manifest: ReleaseManifest, name: string) => {
    const result = await buildSourceCandidates({
      source: "soulseek",
      request: trackRequestFor(job("Closer", "rec-3"), manifest),
      results: [
        {
          file: `The Band/The Album/03 - ${name}.flac`,
          filename: `The Band/The Album/03 - ${name}.flac`,
          durationMs: 220000,
        },
      ],
    });
    return requireFixture(result.evaluations[0]).decision;
  };
  const downloaded = async (manifest: ReleaseManifest, name: string) =>
    (
      await validateDownloadedTrackFile({
        request: trackRequestFor(job("Closer", "rec-3"), manifest),
        source: "soulseek",
        filePath: `/tmp/${name}.flac`,
        options: {
          parseFile: async () =>
            audioMetadata({
              common: {
                title: name,
                artist: "The Band",
                album: "The Album",
              },
              format: {
                duration: 220,
                container: "FLAC",
                lossless: true,
                sampleRate: 44100,
                bitsPerSample: 16,
              },
            }),
        },
      })
    ).decision;
  assert.equal(await offered(live, "Closer (Live)"), "accept");
  assert.equal(await downloaded(live, "Closer (Live)"), "VERIFIED");
  assert.equal(await offered(live, "Closer (Acoustic)"), "reject");
  assert.equal(await offered(studio, "Closer (Live)"), "reject");
  assert.equal(await downloaded(studio, "Closer (Live)"), "CONFLICTED");
});

test("a compilation keeps its Various Artists credit and names only the artists its tracks credit", () => {
  const manifest = toReleaseManifest(
    {
      id: "va-group",
      title: "Hits",
      artistId: "89ad4ac3-39f7-470e-963a-56509c546377",
      artists: [
        {
          id: "89ad4ac3-39f7-470e-963a-56509c546377",
          name: "Various Artists",
        },
        { id: "singer", name: "A Singer", aliases: ["Singer"] },
      ],
    },
    {
      id: "va-release",
      tracks: [
        {
          title: "One",
          recordingId: "one",
          trackPosition: 1,
          artistId: "singer",
        },
        {
          title: "Two",
          recordingId: "two",
          trackPosition: 2,
          artistId: "unlisted",
        },
        { title: "Three", recordingId: "three", trackPosition: 3 },
      ],
    },
  );
  assert.ok(manifest != null);
  assert.equal(manifest.compilation, true);
  assert.deepEqual(manifest.artistNames, ["Various Artists", "A Singer"]);
  assert.deepEqual(
    manifest.tracks.map((entry) => entry.artists),
    [["A Singer"], [], []],
  );
  assert.deepEqual(manifest.tracks[0]?.artistAliases, ["Singer"]);
  assert.deepEqual([...manifest.secondaryTypes], []);
});

test("an edition is refused unless each disc lists every place from the first, every title, and the whole declared tracklist", () => {
  const edition = (tracks: number[][], extra: { trackCount?: number } = {}) =>
    toReleaseManifest(
      { id: "g" },
      {
        id: "edition",
        ...extra,
        tracks: tracks.map(([mediumNumber, trackPosition], index) => ({
          title: `Song ${index + 1}`,
          mediumNumber,
          trackPosition,
        })),
      },
    );
  assert.ok(
    edition([
      [1, 1],
      [1, 2],
      [2, 1],
      [2, 2],
    ]),
  );
  assert.equal(
    edition([
      [1, 1],
      [1, 2],
      [1, 4],
    ]),
    null,
  );
  assert.equal(
    edition([
      [1, 1],
      [1, 2],
      [2, 2],
      [2, 3],
    ]),
    null,
  );
  assert.equal(
    edition(
      [
        [1, 1],
        [1, 2],
      ],
      { trackCount: 3 },
    ),
    null,
  );
  assert.equal(
    edition([
      [1, 1],
      [1, 1],
    ]),
    null,
  );
  assert.equal(
    toReleaseManifest(
      { id: "g" },
      {
        id: "untitled",
        tracks: [{ title: "", trackPosition: 1 }],
      },
    ),
    null,
  );
});

test("repeated recordings with many merged IDs across pressings resolve without quadratic alias matching", () => {
  const silentAOldIds = Array.from({ length: 90 }, (_, index) => `silent-a-old-${index}`);
  const silentBOldIds = Array.from({ length: 90 }, (_, index) => `silent-b-old-${index}`);
  const makeTracks = ({
    silentRecording,
    silentOldIds,
    silentDurationMs,
    openerDurationMs,
  }: {
    silentRecording: string;
    silentOldIds: string[];
    silentDurationMs: number;
    openerDurationMs: number;
  }) => [
    track("Pinion", "nin-1", 1, openerDurationMs),
    track("Wish", "nin-2", 2, 226000),
    track("Last", "nin-3", 3, 284000),
    track("Help Me I Am in Hell", "nin-4", 4, 115000),
    track("Happiness in Slavery", "nin-5", 5, 321000),
    track("Gave Up", "nin-6", 6, 248000),
    ...Array.from({ length: 91 }, (_, offset) =>
      track("[silence]", silentRecording, offset + 7, silentDurationMs, {
        oldRecordingIds: silentOldIds,
      }),
    ),
    track("Physical", "nin-98", 98, 329000),
    track("Suck", "nin-99", 99, 307000),
  ];

  const brokenReleases = [
    ...Array.from({ length: 11 }, (_, index) => ({
      id: `pressing-${index + 1}`,
      title: "Broken",
      status: "Official",
      tracks: makeTracks({
        silentRecording: "silent-a",
        silentOldIds: index === 0 ? [] : silentAOldIds,
        silentDurationMs: 1000 + index * 10,
        openerDurationMs: 62000 + index * 100,
      }),
    })),
    {
      id: "pressing-merged",
      title: "Broken",
      status: "Official",
      tracks: makeTracks({
        silentRecording: "silent-a-old-0",
        silentOldIds: [],
        silentDurationMs: 1500,
        openerDurationMs: 63500,
      }),
    },
    {
      id: "pressing-other-silent",
      title: "Broken",
      status: "Official",
      tracks: makeTracks({
        silentRecording: "silent-b",
        silentOldIds: silentBOldIds,
        silentDurationMs: 5000,
        openerDurationMs: 64000,
      }),
    },
  ];
  const brokenGroup = {
    id: "a1a1a1a1-0000-4000-8000-000000000099",
    title: "Broken",
    artistId: "nin",
    artists: [{ id: "nin", name: "Nine Inch Nails" }],
    releases: brokenReleases,
  };

  const manifest = toReleaseManifest(brokenGroup, brokenReleases[0]);
  assert.ok(manifest != null);
  assert.equal(manifest.tracks.length, 99);
  assert.equal(manifest.tracks[6]?.recordingMbidAliases.length, 90);
  assert.ok(manifest.tracks[6]?.pressingDurationsMs?.includes(1500));
  assert.ok(!manifest.tracks[6]?.pressingDurationsMs?.includes(5000));
  assert.ok(manifest.tracks[0]?.pressingDurationsMs?.includes(64000));
});

test("pseudo-release manifests search and match official track and album titles", async () => {
  const nonLatinGroup = {
    id: "a1a1a1a1-0000-4000-8000-000000000011",
    title: "ワンルームサバイバル",
    artistId: "band",
    artists: [{ id: "band", name: "Serani Poji" }],
    releases: [
      {
        id: "jp-official",
        title: "ワンルームサバイバル",
        status: "Official",
        tracks: [
          track("ワンルームサバイバル", "jp-rec-1", 1, 210000),
          track("ぴぽぴぽ", "jp-rec-2", 2, 195000),
        ],
      },
      {
        id: "en-pseudo",
        title: "One-Room Survival",
        status: "Pseudo-Release",
        tracks: [
          track("One-Room Survival", "jp-rec-1", 1, 210000),
          track("Pipo Pipo", "jp-rec-2", 2, 195000),
        ],
      },
    ],
  };

  const officialManifest = toReleaseManifest(nonLatinGroup, nonLatinGroup.releases[0]);
  assert.ok(officialManifest != null);
  assert.equal(officialManifest.albumAliases, undefined);
  assert.equal(officialManifest.tracks[0]?.titleAliases, undefined);

  const pseudoManifest = toReleaseManifest(nonLatinGroup, nonLatinGroup.releases[1]);
  assert.ok(pseudoManifest != null);
  assert.deepEqual(pseudoManifest.albumAliases, ["ワンルームサバイバル"]);
  assert.deepEqual(
    pseudoManifest.tracks.map((entry) => entry.titleAliases),
    [["ワンルームサバイバル"], ["ぴぽぴぽ"]],
  );

  const request = trackRequestFor(
    {
      artistName: "Serani Poji",
      trackName: "Pipo Pipo",
      albumName: "One-Room Survival",
      trackMbid: "jp-rec-2",
    },
    pseudoManifest,
  );
  assert.ok(request != null);

  const albumQueries = buildAlbumSearchTiers(request).flatMap((tier) => tier.queries);
  assert.ok(albumQueries.includes("Serani Poji One Room Survival"));
  assert.ok(albumQueries.includes("Serani Poji ワンルームサバイバル"));

  const trackQueries = buildTrackSearchTiers(request).flatMap((tier) => tier.queries);
  assert.ok(trackQueries.includes("Serani Poji Pipo Pipo"));
  assert.ok(trackQueries.includes("Serani Poji ぴぽぴぽ"));

  const accepted = await buildSourceCandidates({
    source: "soulseek",
    request,
    results: [
      {
        file: "Serani Poji/ワンルームサバイバル/02 - ぴぽぴぽ.flac",
        filename: "Serani Poji/ワンルームサバイバル/02 - ぴぽぴぽ.flac",
        durationMs: 195000,
      },
    ],
  });
  assert.equal(requireFixture(accepted.evaluations[0]).decision, "accept");

  const rejected = await buildSourceCandidates({
    source: "soulseek",
    request,
    results: [
      {
        file: "Serani Poji/ワンルームサバイバル/02 - ぜんぜん違う曲.flac",
        filename: "Serani Poji/ワンルームサバイバル/02 - ぜんぜん違う曲.flac",
        durationMs: 195000,
      },
    ],
  });
  assert.equal(requireFixture(rejected.evaluations[0]).decision, "reject");

  const validated = await validateDownloadedTrackFile({
    request,
    source: "soulseek",
    filePath: "/tmp/02 - ぴぽぴぽ.flac",
    options: {
      parseFile: async () =>
        audioMetadata({
          common: {
            title: "ぴぽぴぽ",
            artist: "Serani Poji",
            album: "ワンルームサバイバル",
          },
          format: {
            duration: 195,
            container: "FLAC",
            lossless: true,
            sampleRate: 44100,
            bitsPerSample: 16,
          },
        }),
    },
  });
  assert.equal(validated.decision, "VERIFIED");

  const judged = judgeRelease(pseudoManifest, {
    albumLabel: "ワンルームサバイバル",
    artistLabel: "Serani Poji",
    files: [
      {
        title: "ワンルームサバイバル",
        path: "Serani Poji/ワンルームサバイバル/01 - ワンルームサバイバル.flac",
        durationMs: 210000,
        trackNumber: 1,
        discNumber: 1,
      },
      {
        title: "ぴぽぴぽ",
        path: "Serani Poji/ワンルームサバイバル/02 - ぴぽぴぽ.flac",
        durationMs: 195000,
        trackNumber: 2,
        discNumber: 1,
      },
    ],
  });
  assert.equal(judged.kind, "exact");
});

test("jobs named only by punctuation find their own track (#2635)", () => {
  const manifest = {
    tracks: ["/", "\\", "Song"].map((title, index) => ({
      title,
      trackNumber: index + 1,
      discNumber: 1,
      recordingMbid: null,
      recordingMbidAliases: [],
    })),
  };
  const { wanted, offManifest } = mapRequest(manifest, [
    { id: "backslash", trackName: "\\", trackNumber: 2 },
    { id: "slash", trackName: "/" },
    { id: "elsewhere", trackName: "?", trackNumber: 3 },
  ]);
  assert.deepEqual(
    [...wanted],
    [
      [0, "slash"],
      [1, "backslash"],
    ],
  );
  assert.deepEqual(offManifest, ["elsewhere"]);
});
