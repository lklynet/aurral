import { test, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseFile, updateFile } from "music-metadata/node";

import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";
import { json, stubFetch } from "../helpers/stubFetch.ts";
import { useFakeClock } from "../helpers/fakeClock.ts";

useFakeClock();

const tempDir = await mkdtemp(path.join(os.tmpdir(), "aurral-artist-credits-"));
const [isolatedState, { readAurralIdentity, writeAudioMetadata }] = await setupIsolatedBackend(
  "download-artist-credits",
  () => import("../../backend/services/downloadUtils.ts"),
);
const KENDRICK = "381086ea-f511-4aba-bdf9-71c753dc5077";
const SZA = "272989c8-5535-492d-a25c-9f58803e027f";
const job = {
  trackName: "All the Stars",
  artistName: "Kendrick Lamar",
  albumName: "Black Panther: The Album",
  artistMbid: KENDRICK,
  albumMbid: "1d1b6b93-1b3c-4ac6-ad2b-a4bdbc5ae1b5",
  trackMbid: "5d7d5e5b-3e0a-4b83-9a43-6b2fa2a1d6a1",
};

function makeAudio(name: string, codec: string[]) {
  const filePath = path.join(tempDir, name);
  const result = spawnSync(
    "ffmpeg",
    ["-loglevel", "error", "-nostdin", "-y", "-f", "lavfi", "-i", "anullsrc", "-t", "0.2"]
      .concat(codec)
      .concat(["-metadata", "artist=Kendrick Lamar", filePath]),
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return filePath;
}

const isReleaseBrowse = (url: URL, albumMbid: string) =>
  url.hostname === "musicbrainz.org" &&
  url.pathname === "/ws/2/release" &&
  url.searchParams.get("release-group") === albumMbid;

afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
  await rm(tempDir, { recursive: true, force: true });
});

test("a download reads guest credits from v1 album metadata without calling MusicBrainz", async (t) => {
  const releaseMbid = "e5e5e5e5-e5e5-4e5e-8e5e-e5e5e5e5e5e5";
  const albumMbid = "f6f6f6f6-f6f6-4f6f-8f6f-f6f6f6f6f6f6";
  let mbLookups = 0;
  stubFetch(t, (url) => {
    if (url.hostname === "musicbrainz.org") {
      mbLookups += 1;
      return json({}, 404);
    }
    if (url.pathname === `/v1/album/${albumMbid}`) {
      return json({
        id: albumMbid,
        title: job.albumName,
        artistId: KENDRICK,
        artists: [
          { id: KENDRICK, name: "Kendrick Lamar" },
          { id: SZA, name: "SZA" },
        ],
        releases: [
          {
            id: releaseMbid,
            status: "Official",
            tracks: [
              {
                id: "track-1",
                recordingId: job.trackMbid,
                title: job.trackName,
                trackPosition: 1,
                mediumNumber: 1,
                artistId: KENDRICK,
                credits: [
                  { id: KENDRICK, name: "Kendrick Lamar", joinPhrase: " & " },
                  { id: SZA, name: "SZA", joinPhrase: "" },
                ],
              },
            ],
          },
        ],
      });
    }
    return json({}, 404);
  });
  const files = [
    makeAudio("stars.mp3", ["-c:a", "libmp3lame"]),
    makeAudio("stars.flac", ["-c:a", "flac"]),
    makeAudio("stars.m4a", ["-c:a", "aac"]),
    makeAudio("stars.aac", ["-c:a", "aac", "-f", "adts"]),
  ];

  for (const filePath of files) {
    await writeAudioMetadata(filePath, { ...job, albumMbid, releaseMbid });
  }

  assert.equal(mbLookups, 0);
  for (const filePath of files) {
    const metadata = await parseFile(filePath);
    const { common } = metadata;
    assert.equal(readAurralIdentity(metadata)?.trackMbid, job.trackMbid, filePath);
    assert.equal(common.artist, "Kendrick Lamar & SZA", filePath);
    assert.deepEqual(common.artists, ["Kendrick Lamar", "SZA"], filePath);
    assert.deepEqual(common.mbArtistId, [KENDRICK, SZA], filePath);
    assert.equal(common.albumArtist, "Kendrick Lamar", filePath);
    assert.equal(common.mbAlbumArtistId?.[0], KENDRICK, filePath);
  }
});

test("a download fills guest credits from the MusicBrainz album fallback once per album when the album file is missing", async (t) => {
  const albumMbid = "a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0";
  const releaseMbid = "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1";
  let releaseBrowseCalls = 0;
  stubFetch(t, (url) => {
    if (url.hostname === "musicbrainz.org" && url.pathname === `/ws/2/release-group/${albumMbid}`) {
      return json({
        id: albumMbid,
        title: job.albumName,
        "primary-type": "Album",
        "artist-credit": [
          { name: "Kendrick Lamar", artist: { id: KENDRICK, name: "Kendrick Lamar" } },
        ],
      });
    }
    if (isReleaseBrowse(url, albumMbid)) {
      releaseBrowseCalls += 1;
      return json({
        releases: [
          {
            id: releaseMbid,
            title: job.albumName,
            status: "Official",
            media: [
              {
                position: 1,
                tracks: [
                  {
                    id: "t-1",
                    position: 1,
                    title: job.trackName,
                    "artist-credit": [
                      { name: "Kendrick Lamar", joinphrase: " & ", artist: { id: KENDRICK } },
                      { name: "SZA", joinphrase: "", artist: { id: SZA } },
                    ],
                    recording: { id: job.trackMbid },
                  },
                ],
              },
            ],
          },
        ],
      });
    }
    return json({}, 404);
  });
  const files = [
    makeAudio("mb-1.flac", ["-c:a", "flac"]),
    makeAudio("mb-2.flac", ["-c:a", "flac"]),
  ];

  for (const filePath of files) {
    await writeAudioMetadata(filePath, { ...job, albumMbid, releaseMbid });
  }

  assert.equal(releaseBrowseCalls, 1);
  for (const filePath of files) {
    const { common } = await parseFile(filePath);
    assert.equal(common.artist, "Kendrick Lamar & SZA", filePath);
    assert.deepEqual(common.artists, ["Kendrick Lamar", "SZA"], filePath);
    assert.deepEqual(common.mbArtistId, [KENDRICK, SZA], filePath);
  }
});

test("a download keeps its album artist when album metadata is unavailable", async (t) => {
  const albumMbid = "b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1";
  const releaseMbid = "b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2";
  stubFetch(t, () => json({}, 500));
  const filePath = makeAudio("down-1.flac", ["-c:a", "flac"]);

  await writeAudioMetadata(filePath, { ...job, albumMbid, releaseMbid });

  const { common } = await parseFile(filePath);
  assert.equal(common.artist, "Kendrick Lamar");
  assert.deepEqual(common.mbArtistId, [KENDRICK]);
});

test("re-tagging a file with a credit for one artist replaces an uploader's list of others", async (t) => {
  const albumMbid = "c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2";
  const releaseMbid = "c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3";
  stubFetch(t, (url) =>
    url.pathname === `/v1/album/${albumMbid}`
      ? json({
          id: albumMbid,
          title: job.albumName,
          artistId: KENDRICK,
          artists: [{ id: KENDRICK, name: "Kendrick Lamar" }],
          releases: [
            {
              id: releaseMbid,
              status: "Official",
              tracks: [
                {
                  id: "track-1",
                  recordingId: job.trackMbid,
                  title: job.trackName,
                  artistId: KENDRICK,
                },
              ],
            },
          ],
        })
      : json({}, 404),
  );
  const filePath = makeAudio("solo.flac", ["-c:a", "flac"]);
  await updateFile(filePath, { native: { ARTISTS: ["Kendrick Lamar", "Someone Else"] } });

  await writeAudioMetadata(filePath, { ...job, albumMbid, releaseMbid });

  const { common } = await parseFile(filePath);
  assert.deepEqual(common.artists, ["Kendrick Lamar"]);
});

test("a track request takes its album artist from the album's main artist", async (t) => {
  const releaseMbid = "d4d4d4d4-d4d4-4d4d-8d4d-d4d4d4d4d4d4";
  const albumMbid = "fce8fe8b-9402-3893-b4a2-5bacefdb8f1f";
  const albumArtist = "11bf566b-a73e-4e8c-ba82-83fdcddd0aed";
  const performer = "f98a61b4-0000-4000-8000-000000000001";
  stubFetch(t, (url) =>
    url.pathname === `/v1/album/${albumMbid}`
      ? json({
          id: albumMbid,
          title: "Hôtel Costes 9",
          artistId: albumArtist,
          artists: [
            { id: performer, name: "One Self" },
            { id: albumArtist, name: "Stéphane Pompougnac" },
          ],
          genres: ["downtempo"],
          releases: [
            {
              id: releaseMbid,
              status: "Official",
              tracks: [
                {
                  id: "track-1",
                  recordingId: job.trackMbid,
                  title: "Bluebird",
                  artistId: performer,
                },
              ],
            },
          ],
        })
      : json({}, 404),
  );
  const filePath = makeAudio("bluebird.flac", ["-c:a", "flac"]);

  await writeAudioMetadata(filePath, {
    ...job,
    artistName: "One Self",
    albumName: "Hôtel Costes 9",
    albumMbid,
    artistMbid: performer,
    trackName: "Bluebird",
    releaseMbid,
  });

  const { common } = await parseFile(filePath);
  assert.equal(common.artist, "One Self");
  assert.equal(common.albumArtist, "Stéphane Pompougnac");
  assert.equal(common.mbAlbumArtistId?.[0], albumArtist);
});

test("a download takes its disc subtitle from the chosen release medium or clears an uploader subtitle", async (t) => {
  const releaseMbid = "e4e4e4e4-e4e4-4e4e-8e4e-e4e4e4e4e4e4";
  const albumMbid = "e5e5e5e5-e5e5-4e5e-8e5e-e5e5e5e5e5e4";
  const disc1Track = "11111111-1111-4111-8111-111111111112";
  const disc2Track = "22222222-2222-4222-8222-222222222223";
  stubFetch(t, (url) =>
    url.pathname === `/v1/album/${albumMbid}`
      ? json({
          id: albumMbid,
          title: "Double Album",
          artistId: KENDRICK,
          artists: [{ id: KENDRICK, name: "Kendrick Lamar" }],
          releases: [
            {
              id: releaseMbid,
              status: "Official",
              media: [
                { position: 1, format: "CD", name: "Dawn" },
                { position: 2, format: "CD", name: "" },
              ],
              tracks: [
                {
                  id: "track-1",
                  recordingId: disc1Track,
                  title: "First Light",
                  trackPosition: 1,
                  mediumNumber: 1,
                  artistId: KENDRICK,
                },
                {
                  id: "track-2",
                  recordingId: disc2Track,
                  title: "Nightfall",
                  trackPosition: 1,
                  mediumNumber: 2,
                  artistId: KENDRICK,
                },
              ],
            },
          ],
        })
      : json({}, 404),
  );
  const disc1 = makeAudio("disc1.flac", ["-c:a", "flac"]);
  const disc2 = makeAudio("disc2.flac", ["-c:a", "flac"]);
  await updateFile(disc1, { discSubtitle: ["Wrong Subtitle"] });
  await updateFile(disc2, { discSubtitle: ["Bonus Disc"] });

  await writeAudioMetadata(disc1, {
    ...job,
    albumMbid,
    releaseMbid,
    albumName: "Double Album",
    trackName: "First Light",
    trackMbid: disc1Track,
    discNumber: 1,
  });
  await writeAudioMetadata(disc2, {
    ...job,
    albumMbid,
    releaseMbid,
    albumName: "Double Album",
    trackName: "Nightfall",
    trackMbid: disc2Track,
    discNumber: 2,
  });

  assert.deepEqual((await parseFile(disc1)).common.discSubtitle, ["Dawn"]);
  assert.equal((await parseFile(disc2)).common.discSubtitle, undefined);
});

test("a download replaces uploader edition tags with the chosen release's tags and clears stale ones", async (t) => {
  const releaseMbid = "f4f4f4f4-f4f4-4f4f-8f4f-f4f4f4f4f4f4";
  const albumMbid = "f5f5f5f5-f5f5-4f5f-8f5f-f5f5f5f5f5f5";
  const track1Recording = "33333333-3333-4333-8333-333333333331";
  const track1ReleaseTrack = "44444444-4444-4444-8444-444444444441";
  stubFetch(t, (url) =>
    url.pathname === `/v1/album/${albumMbid}`
      ? json({
          id: albumMbid,
          title: "Chosen Edition",
          artistId: KENDRICK,
          artists: [{ id: KENDRICK, name: "Kendrick Lamar" }],
          releases: [
            {
              id: releaseMbid,
              status: "Official",
              country: ["GB"],
              label: ["RCA"],
              media: [{ position: 1, format: "CD", name: "" }],
              tracks: [
                {
                  id: track1ReleaseTrack,
                  recordingId: track1Recording,
                  title: "Track One",
                  trackPosition: 1,
                  mediumNumber: 1,
                  artistId: KENDRICK,
                },
                {
                  id: "55555555-5555-4555-8555-555555555552",
                  recordingId: "66666666-6666-4666-8666-666666666662",
                  title: "Track Two",
                  trackPosition: 2,
                  mediumNumber: 1,
                  artistId: KENDRICK,
                },
              ],
            },
          ],
        })
      : json({}, 404),
  );
  const filePath = makeAudio("chosen-edition.flac", ["-c:a", "flac"]);
  await updateFile(filePath, {
    trackTotal: 14,
    discTotal: 2,
    releaseCountry: "US",
    labels: ["Wrong Label"],
    media: "Digital Media",
    barcode: "828766642827",
    catalogNumber: ["WRONG-CAT-1"],
    discSubtitle: ["Bonus Disc"],
    mbReleaseTrackId: "99999999-9999-4999-8999-999999999999",
  });

  await writeAudioMetadata(filePath, {
    ...job,
    albumMbid,
    releaseMbid,
    albumName: "Chosen Edition",
    trackName: "Track One",
    trackMbid: track1Recording,
    trackNumber: 1,
    discNumber: 1,
  });

  const { common } = await parseFile(filePath);
  assert.equal(common.trackTotal, 2);
  assert.equal(common.discTotal, 1);
  assert.equal(common.releaseCountry, "GB");
  assert.deepEqual(common.labels, ["RCA"]);
  assert.equal(common.media, "CD");
  assert.equal(common.mbReleaseTrackId, track1ReleaseTrack);
  assert.equal(common.barcode, undefined);
  assert.equal(common.catalogNumber, undefined);
  assert.equal(common.discSubtitle, undefined);
});

test("without a resolved release a download does not mix the requested album with source edition tags", async () => {
  for (const [name, codec] of [
    ["edition.flac", "flac"],
    ["edition.mp3", "libmp3lame"],
  ] as const) {
    const file = makeAudio(name, ["-c:a", codec]);
    await updateFile(file, {
      album: "Source Sampler",
      trackNumber: 8,
      trackTotal: 12,
      discNumber: 2,
      discTotal: 2,
      barcode: "828766642827",
      labels: ["Source Label"],
      catalogNumber: ["SOURCE"],
      mbReleaseId: "33333333-3333-4333-8333-333333333331",
      mbReleaseTrackId: "44444444-4444-4444-8444-444444444441",
      isrcs: ["DEYS32100803"],
    });
    await writeAudioMetadata(file, {
      artistName: "Artist Name",
      trackName: "Correct Track",
      albumName: "Requested Album",
      releaseYear: "2024",
      trackNumber: 14,
      discNumber: 1,
      albumTrackCount: 16,
    });
    const { common } = await parseFile(file);
    assert.equal(common.album, "Requested Album");
    assert.equal(common.trackNumber, 14);
    assert.equal(common.trackTotal, undefined);
    assert.equal(common.discNumber, 1);
    assert.equal(common.discTotal, undefined);
    assert.equal(common.barcode, undefined);
    assert.equal(common.labels, undefined);
    assert.equal(common.catalogNumber, undefined);
    assert.equal(common.mbReleaseId, undefined);
    assert.equal(common.mbReleaseTrackId, undefined);
    assert.deepEqual(common.isrcs, ["DEYS32100803"]);
  }
});

test("matching album tags survive a download without a resolved release", async () => {
  const file = makeAudio("matching.flac", ["-c:a", "flac"]);
  await updateFile(file, {
    album: "Sampler",
    trackNumber: 8,
    trackTotal: 12,
    barcode: "828766642827",
  });
  await writeAudioMetadata(file, { albumName: "Sampler", trackNumber: 8 });
  const { common } = await parseFile(file);
  assert.equal(common.trackTotal, 12);
  assert.equal(common.barcode, "828766642827");
});

test("a position beyond an unresolved edition's totals invalidates them even for the same title", async () => {
  const file = makeAudio("same-title.flac", ["-c:a", "flac"]);
  await updateFile(file, {
    album: "Sampler",
    trackTotal: 12,
    discTotal: 1,
    barcode: "828766642827",
  });
  await writeAudioMetadata(file, { albumName: "Sampler", trackNumber: 14, discNumber: 2 });
  const { common } = await parseFile(file);
  assert.equal(common.trackTotal, undefined);
  assert.equal(common.discTotal, undefined);
  assert.equal(common.barcode, undefined);
});

test("a known release ID takes precedence over the album spelling when the lookup is unavailable", async () => {
  const file = makeAudio("known-release.flac", ["-c:a", "flac"]);
  const releaseMbid = "33333333-3333-4333-8333-333333333331";
  await updateFile(file, {
    album: "Sampler (Deluxe)",
    mbReleaseId: releaseMbid,
    barcode: "828766642827",
  });
  await writeAudioMetadata(file, { albumName: "Sampler", releaseMbid });
  assert.equal((await parseFile(file)).common.barcode, "828766642827");

  const replacement = "33333333-3333-4333-8333-333333333332";
  await writeAudioMetadata(file, { albumName: "Sampler", releaseMbid: replacement });
  const { common } = await parseFile(file);
  assert.equal(common.mbReleaseId, replacement);
  assert.equal(common.barcode, undefined);
});
