import { requireFixture } from "../playlists/fixtures.ts";
import { test, beforeEach, afterEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { http } from "../../lib/http.ts";

import { setupIsolatedBackend, cleanupIsolatedState } from "../helpers/backendTestHarness.ts";
import {
  clearMetadataProviderCaches,
  getAlbumByMbid,
} from "../../backend/services/providers/metadataProvider.ts";
import { clearReleaseManifests } from "../../backend/services/releaseResolver.ts";
import { clearDeezerCaches } from "../../backend/services/apiClients/deezer.ts";
import { pickResolvedDurationMs } from "../../backend/services/providers/metadataRanking.ts";
import { VARIOUS_ARTISTS_MBID } from "../../lib/artistCredit.ts";
import { toNormalizedTrack } from "../../backend/services/providers/metadataMappers.ts";

const [isolatedState, { dbOps }, { resolveTrackSearchContext, pickDeezerTrackLength }] =
  await setupIsolatedBackend(
    "track-search-context",
    () => import("../../backend/db/helpers/index.ts"),
    () => import("../../backend/services/downloadJobs/trackSearchContext.ts"),
  );

// Metadata's rate limit runs on fake time that moves to each next timer. The
// rate limit remembers that time between tests, so the clock never goes back.
let now = Date.now();
afterAll(async () => {
  await cleanupIsolatedState(isolatedState);
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now });
  vi.setTimerTickMode("nextTimerAsync");
});
afterEach(() => {
  now = Date.now();
});

test("release-track IDs are not treated as recording IDs, and merged recording IDs are kept", () => {
  assert.deepEqual(
    toNormalizedTrack({
      id: "release-track-id",
      title: "Song",
      oldRecordingIds: ["merged-recording-id"],
    }),
    {
      id: "release-track-id",
      recordingId: "",
      title: "Song",
      trackNumber: null,
      trackPosition: null,
      mediumNumber: null,
      durationMs: null,
      artistId: null,
      oldRecordingIds: ["merged-recording-id"],
    },
  );
});

test("pickResolvedDurationMs replaces a stale playlist duration with the matched release duration", () => {
  assert.equal(
    pickResolvedDurationMs({
      playlistDurationMs: 524773,
      matchedTrackDurationMs: 222813,
    }),
    222813,
  );
});

function stubMetadata(
  t: import("vite-plus/test").TestContext,
  respond: (
    path: string,
    params: NonNullable<NonNullable<Parameters<typeof http.get>[1]>["query"]>,
  ) => unknown,
) {
  const originalSettings = dbOps.getSettings();
  dbOps.updateSettings({
    ...originalSettings,
    integrations: {
      ...originalSettings.integrations,
      metadata: {
        ...originalSettings.integrations.metadata,
        baseUrl: "https://brainzmash.example.test",
      },
    },
  });
  clearMetadataProviderCaches();
  clearReleaseManifests();
  t.onTestFinished(() => {
    clearMetadataProviderCaches();
    clearReleaseManifests();
    dbOps.updateSettings(originalSettings);
  });
  return vi.spyOn(http, "get").mockImplementation(async (url, options) => ({
    status: 200,
    statusText: "OK",
    headers: {},
    data: respond(new URL(url).pathname, options?.query || {}) ?? {},
  }));
}

test("resolveTrackSearchContext replaces a stale album MBID before resolving duration", async (t) => {
  stubMetadata(t, (path, params) => {
    if (path === "/v1/search/album") {
      return {
        albums: params.artist
          ? [
              {
                id: "wrong-album",
                title: "Jet Set Radio",
                artistId: "wrong-artist",
                artistName: "Vulgar Unicorn",
              },
            ]
          : [
              {
                id: "correct-album",
                title: "Jet Set Radio Future Original Sound Tracks",
                artistId: "correct-artist",
                artistName: "長沼英樹",
                releaseDate: "2002-03-20",
              },
            ],
      };
    }
    if (path === "/v1/album/wrong-album") {
      return {
        id: "wrong-album",
        title: "Jet Set Radio",
        artistId: "wrong-artist",
        artists: [{ id: "wrong-artist", name: "Vulgar Unicorn" }],
        releases: [
          {
            id: "wrong-release",
            status: "Official",
            tracks: [
              {
                title: "I Saw the Messenger of the New God There",
                trackPosition: 4,
                durationMs: 524773,
                recordingId: "wrong-track",
              },
            ],
          },
        ],
      };
    }
    if (path === "/v1/album/correct-album") {
      return {
        id: "correct-album",
        title: "Jet Set Radio Future Original Sound Tracks",
        artistId: "correct-artist",
        artists: [{ id: "correct-artist", name: "長沼英樹", aliases: ["Hideki Naganuma"] }],
        releaseDate: "2002-03-20",
        releases: [
          {
            id: "correct-release",
            status: "Official",
            releaseDate: "2002-03-20",
            tracks: [
              {
                title: "The Concept of Love",
                trackPosition: 1,
                durationMs: 222813,
                recordingId: "correct-track",
              },
            ],
          },
        ],
      };
    }
    return null;
  });

  const resolved = await resolveTrackSearchContext({
    artistName: "Hideki Naganuma",
    trackName: "The Concept of Love",
    albumName: "Jet Set Radio Future SEGA Original Tracks",
    artistMbid: "wrong-artist",
    albumMbid: "wrong-album",
    durationMs: 524773,
    trackNumber: 4,
  });

  assert.equal(resolved.albumMbid, "correct-album");
  assert.equal(resolved.artistMbid, "correct-artist");
  assert.equal(resolved.durationMs, 222813);
  assert.equal(resolved.trackNumber, 1);
  assert.deepEqual(resolved.albumTrackTitles, ["The Concept of Love"]);
});

test("resolveTrackSearchContext preserves a recording from a non-representative edition", async (t) => {
  const get = stubMetadata(t, (path) => {
    assert.equal(path, "/v1/album/b1392450-e666-3926-a536-22c65f834433");
    return {
      id: "b1392450-e666-3926-a536-22c65f834433",
      title: "OK Computer",
      artistId: "earlier-alias-artist",
      artists: [
        {
          id: "earlier-alias-artist",
          name: "Different Artist",
          aliases: ["Radiohead"],
        },
        { id: "a74b1b7f-71a5-4011-9441-d0b5e4122711", name: "Radiohead" },
      ],
      releases: [
        {
          id: "ok-computer-representative",
          status: "Official",
          tracks: [
            {
              id: "airbag-representative-track",
              recordingId: "airbag-representative-recording",
              title: "Airbag",
              trackPosition: 1,
              durationMs: 287000,
            },
            {
              id: "paranoid-representative-track",
              recordingId: "paranoid-representative-recording",
              title: "Paranoid Android",
              trackPosition: 2,
              durationMs: 382000,
            },
          ],
        },
        {
          id: "ok-computer-remaster",
          status: "Official",
          tracks: [
            {
              id: "airbag-remaster-track",
              recordingId: "airbag-remaster-recording",
              title: "Airbag",
              trackPosition: 1,
              durationMs: 288000,
            },
            {
              id: "release-track-from-musicbrainz",
              recordingId: "recording-from-musicbrainz",
              title: "Paranoid Android",
              trackPosition: 2,
              durationMs: 383000,
            },
          ],
        },
      ],
    };
  });
  const job = {
    artistName: "Radiohead",
    trackName: "Paranoid Android",
    albumName: "OK Computer",
    artistMbid: "a74b1b7f-71a5-4011-9441-d0b5e4122711",
    albumMbid: "b1392450-e666-3926-a536-22c65f834433",
    trackMbid: "recording-from-musicbrainz",
    durationMs: 383000,
    trackNumber: 2,
    albumTrackTitles: ["Airbag", "Paranoid Android"],
    artistAliases: ["Radio Head"],
  };
  const resolved = await resolveTrackSearchContext(job);
  assert.equal(get.mock.calls.length, 1);
  assert.equal(resolved.artistMbid, job.artistMbid);
  assert.equal(resolved.trackMbid, job.trackMbid);
  assert.equal(resolved.trackNumber, 2);
  assert.deepEqual(resolved.albumTrackTitles, job.albumTrackTitles);
});

test("resolveTrackSearchContext learns a track's disc and keeps a known disc for a recording on two discs", async (t) => {
  const track = (
    mediumNumber: number,
    trackPosition: number,
    title: string,
    recordingId: string,
  ) => ({
    id: `${recordingId}-${mediumNumber}`,
    recordingId,
    title,
    trackPosition,
    mediumNumber,
    durationMs: 200000,
  });
  stubMetadata(t, () => ({
    id: "sixteen-stone",
    title: "Sixteen Stone",
    artistId: "bush",
    artists: [{ id: "bush", name: "Bush" }],
    releases: [
      {
        id: "deluxe",
        status: "Official",
        tracks: [
          track(1, 1, "Swim", "swim"),
          track(1, 3, "Bomb", "bomb"),
          track(2, 1, "Swim", "swim-demo"),
          track(2, 3, "Bomb", "bomb"),
        ],
      },
    ],
  }));
  const resolve = (trackMbid: string, trackNumber: number, discNumber: number | null) =>
    resolveTrackSearchContext({
      artistName: "Bush",
      trackName: trackNumber === 1 ? "Swim" : "Bomb",
      albumName: "Sixteen Stone",
      artistMbid: "bush",
      albumMbid: "sixteen-stone",
      trackMbid,
      durationMs: 200000,
      trackNumber,
      discNumber,
      albumTrackTitles: ["Swim", "Bomb", "Swim", "Bomb"],
      artistAliases: ["Bush"],
    });

  const positions = await Promise.all([
    resolve("swim-demo", 1, null),
    resolve("bomb", 3, null),
    resolve("bomb", 3, 2),
  ]);
  assert.deepEqual(
    positions.map(({ discNumber, trackNumber }) => [discNumber, trackNumber]),
    [
      [2, 1],
      [1, 3],
      [2, 3],
    ],
  );
});

test("resolveTrackSearchContext repairs a stored Last.fm release-track ID", async (t) => {
  stubMetadata(t, (path) => {
    assert.equal(path, "/v1/album/legacy-album");
    return {
      id: "legacy-album",
      title: "ROCKISDEAD",
      artistId: "legacy-artist",
      artists: [{ id: "legacy-artist", name: "Dorothy" }],
      releases: [
        {
          id: "legacy-release",
          status: "Official",
          tracks: [
            {
              id: "be758dcb-9166-4c33-87ff-30ba2d32e501",
              recordingId: "befc26a0-5403-4d73-b0f8-3f6a6fb0c292",
              title: "What's Coming To Me",
              trackPosition: 1,
              durationMs: 203000,
            },
          ],
        },
      ],
    };
  });

  const resolved = await resolveTrackSearchContext({
    artistName: "Dorothy",
    trackName: "What's Coming To Me",
    albumName: "ROCKISDEAD",
    artistMbid: "legacy-artist",
    albumMbid: "legacy-album",
    trackMbid: "be758dcb-9166-4c33-87ff-30ba2d32e501",
    durationMs: 203000,
    trackNumber: 1,
    albumTrackCount: 1,
    albumTrackTitles: ["What's Coming To Me"],
    artistAliases: ["Dorothy"],
  });

  assert.equal(resolved.trackMbid, "befc26a0-5403-4d73-b0f8-3f6a6fb0c292");
});

test("resolveTrackSearchContext drops an unverified stored recording ID", async (t) => {
  clearMetadataProviderCaches();
  t.onTestFinished(() => clearMetadataProviderCaches());
  vi.spyOn(http, "get").mockImplementation(async () => {
    const error = Object.assign(new Error("metadata unavailable"), { response: { status: 503 } });

    throw error;
  });

  const resolved = await resolveTrackSearchContext({
    artistName: "Legacy Artist",
    trackName: "Legacy Song",
    albumName: "Legacy Album",
    artistMbid: "legacy-artist-unavailable",
    albumMbid: "legacy-album-unavailable",
    trackMbid: "unverified-track-id",
    durationMs: 180000,
    trackNumber: 1,
    albumTrackCount: 1,
    albumTrackTitles: ["Legacy Song"],
    artistAliases: ["Legacy Artist"],
  });

  assert.equal(resolved.trackMbid, null);
});

const artistEntry = (id: string, name: string, extra: { disambiguation?: string } = {}) => ({
  id,
  name,
  type: "Group",
  ...extra,
});
const albumEntry = (
  id: string,
  title: string,
  artist: ReturnType<typeof artistEntry>,
  tracks: string[] | null = null,
) => ({
  id,
  title,
  type: "Album",
  artistId: artist.id,
  artistName: artist.name,
  artists: [artist],
  ...(tracks && {
    releases: [
      {
        id: `${id}-release`,
        status: "Official",
        tracks: tracks.map((name, index) => ({
          title: name,
          trackPosition: index + 1,
          mediumNumber: 1,
          durationMs: 200000,
          recordingId: `${id}-${index + 1}`,
        })),
      },
    ],
  }),
});

test("a download credited to an artist and a guest takes the lead artist, and not another artist's album of the same title", async (t) => {
  const lead = artistEntry("dance-gavin-dance", "Dance Gavin Dance");
  const namesake = artistEntry("andrew-dance", "Andrew Dance", { disambiguation: "techno artist" });
  const other = artistEntry("other-band", "Other Band");
  stubMetadata(t, (path, params) => {
    if (path === "/v1/search/artist") {
      return { artists: params.q === "Dance Gavin Dance" ? [lead] : [lead, namesake] };
    }
    if (path === "/v1/search/album")
      return {
        albums: params.artist ? [] : [albumEntry("other-afterburner", "Afterburner", other)],
      };
    if (path === "/v1/album/other-afterburner")
      return albumEntry("other-afterburner", "Afterburner", other, ["Afterburner"]);
    return null;
  });

  const resolved = await resolveTrackSearchContext({
    artistName: "Dance Gavin Dance feat. Andrew Wells",
    trackName: "Afterburner",
    albumName: "Afterburner",
  });

  assert.equal(resolved.artistMbid, "dance-gavin-dance");
  assert.equal(resolved.albumMbid, null);
  assert.equal(resolved.trackMbid, null);

  for (const complete of [false, true]) {
    const existing = await resolveTrackSearchContext({
      artistName: "Dance Gavin Dance feat. Andrew Wells",
      artistMbid: "dance-gavin-dance",
      artistAliases: ["Dance Gavin Dance"],
      trackName: "Afterburner",
      albumName: "Afterburner",
      albumMbid: "other-afterburner",
      ...(complete && {
        trackMbid: "other-afterburner-1",
        durationMs: 200000,
        trackNumber: 1,
        albumTrackTitles: ["Afterburner"],
      }),
    });
    assert.equal(existing.artistMbid, "dance-gavin-dance");
    assert.equal(existing.albumMbid, null);
    assert.equal(existing.trackMbid, null);
    assert.equal(existing.trackNumber, null);
    assert.deepEqual([...(existing.albumTrackTitles ?? [])], []);
  }
});

test('a download credited with "&" takes the artist MusicBrainz names with "and"', async (t) => {
  const band = artistEntry("belle-and-sebastian", "Belle and Sebastian");
  const namesake = artistEntry("sebastian", "Sebastian", { disambiguation: "French producer" });
  stubMetadata(t, (path) => (path === "/v1/search/artist" ? { artists: [namesake, band] } : null));

  const resolved = await resolveTrackSearchContext({
    artistName: "Belle & Sebastian",
    trackName: "The Boy with the Arab Strap",
  });

  assert.equal(resolved.artistMbid, "belle-and-sebastian");
});

test("a track that names no album takes the album its song is on, when that album lists it", async (t) => {
  const band = artistEntry("station-band", "Station Band");
  const hit = (title: string, albumId: string) => ({
    recordingId: `rec-${albumId}`,
    title,
    artistId: band.id,
    artistName: band.name,
    albumId,
  });
  stubMetadata(t, (path, params) => {
    if (path === "/v1/search/artist") return { artists: [band] };
    if (path === "/v1/search/track")
      return {
        tracks: [hit(`${params.q} (Live)`, "live-album"), hit(String(params.q), "station-album")],
      };
    if (path === "/v1/album/live-album")
      return albumEntry("live-album", "Live Album", band, ["Radio Song (Live)"]);
    if (path === "/v1/album/station-album")
      return albumEntry("station-album", "Station Album", band, ["Opener", "Radio Song"]);
    return null;
  });

  const listed = await resolveTrackSearchContext({
    artistName: "Station Band",
    trackName: "Radio Song",
  });
  assert.equal(listed.albumMbid, "station-album");
  assert.equal(listed.albumName, "Station Album");
  assert.equal(listed.trackMbid, "station-album-2");
  assert.equal(listed.trackNumber, 2);

  const unlisted = await resolveTrackSearchContext({
    artistName: "Station Band",
    trackName: "Other Song",
  });
  assert.equal(unlisted.artistMbid, "station-band");
  assert.equal(unlisted.albumMbid, null);
  assert.equal(unlisted.trackMbid, null);
});

test("a track that names no album takes the release it came out on, not the hits album that carries it later", async (t) => {
  const artist = artistEntry("calvin-harris", "Calvin Harris feat. Rihanna");
  const release = (albumId: string, albumTitle: string) => ({
    recordingId: `recording-${albumId}`,
    title: "This Is What You Came For",
    artistId: artist.id,
    artistName: artist.name,
    albumId,
    albumTitle,
  });
  const fetched: string[] = [];
  stubMetadata(t, (path: string) => {
    if (path === "/v1/search/track") {
      return {
        tracks: [
          release("96-months", "96 Months"),
          release("now-60", "Now That's What I Call Music! 60"),
          release("single", "This Is What You Came For"),
        ],
      };
    }
    if (path === `/v1/artist/${artist.id}`) {
      return {
        ...artist,
        albums: [
          {
            id: "96-months",
            title: "96 Months",
            type: "Album",
            secondaryTypes: [],
            firstReleaseDate: "2024-08-09",
          },
          {
            id: "now-60",
            title: "Now That's What I Call Music! 60",
            type: "Album",
            secondaryTypes: ["Compilation"],
            firstReleaseDate: "2016-11-04",
          },
          {
            id: "single",
            title: "This Is What You Came For",
            type: "Single",
            secondaryTypes: [],
            firstReleaseDate: "2016-04-30",
          },
        ],
      };
    }
    fetched.push(path);
    if (path === "/v1/album/single")
      return albumEntry("single", "This Is What You Came For", artist, [
        "This Is What You Came For",
      ]);
    return null;
  });

  const resolved = await resolveTrackSearchContext({
    artistName: "Calvin Harris feat. Rihanna",
    artistMbid: artist.id,
    trackName: "This Is What You Came For",
  });

  assert.equal(resolved.albumMbid, "single");
  assert.equal(resolved.albumName, "This Is What You Came For");
  assert.deepEqual(fetched, ["/v1/album/single"]);
});

test("a release that does not list the song gives way to the next one the artist put out", async (t) => {
  const artist = artistEntry("second-take", "Second Take");
  const hit = (albumId: string) => ({
    recordingId: `recording-${albumId}`,
    title: "Signature Song",
    artistId: artist.id,
    artistName: artist.name,
    albumId,
    albumTitle: albumId,
  });
  stubMetadata(t, (path: string) => {
    if (path === "/v1/search/track") return { tracks: [hit("first-cut"), hit("own-album")] };
    if (path === `/v1/artist/${artist.id}`) {
      return {
        ...artist,
        albums: [
          {
            id: "first-cut",
            title: "First Cut",
            type: "Album",
            secondaryTypes: [],
            firstReleaseDate: "2010-01-01",
          },
          {
            id: "own-album",
            title: "Own Album",
            type: "Album",
            secondaryTypes: [],
            firstReleaseDate: "2016-05-01",
          },
        ],
      };
    }
    if (path === "/v1/album/first-cut")
      return albumEntry("first-cut", "First Cut", artist, ["Something Else"]);
    if (path === "/v1/album/own-album")
      return albumEntry("own-album", "Own Album", artist, ["Signature Song"]);
    return null;
  });

  const resolved = await resolveTrackSearchContext({
    artistName: "Second Take",
    artistMbid: artist.id,
    trackName: "Signature Song",
  });

  assert.equal(resolved.albumMbid, "own-album");
  assert.equal(resolved.trackMbid, "own-album-1");
});

test("a track that names an album keeps that album over the artist's own earlier release", async (t) => {
  const artist = artistEntry("named-album", "Named Album Band");
  const hit = (albumId: string, albumTitle: string) => ({
    recordingId: `recording-${albumId}`,
    title: "Named Song",
    artistId: artist.id,
    artistName: artist.name,
    albumId,
    albumTitle,
  });
  stubMetadata(t, (path: string) => {
    if (path === "/v1/search/track")
      return { tracks: [hit("hits", "Greatest Hits"), hit("single", "Named Song")] };
    if (path === `/v1/artist/${artist.id}`)
      return {
        ...artist,
        albums: [
          {
            id: "hits",
            title: "Greatest Hits",
            type: "Album",
            secondaryTypes: ["Compilation"],
            firstReleaseDate: "2016-01-01",
          },
          {
            id: "single",
            title: "Named Song",
            type: "Single",
            secondaryTypes: [],
            firstReleaseDate: "2009-01-01",
          },
        ],
      };
    return null;
  });
  const { findTrackReleaseGroup } =
    await import("../../backend/services/apiClients/crossProvider.ts");

  const named = await findTrackReleaseGroup({
    artistMbid: artist.id,
    artistName: artist.name,
    trackName: "Named Song",
    albumName: "Greatest Hits",
  });

  assert.equal(named, "hits");
});

test("a track the search index leaves out takes its studio release over an earlier live one", async (t) => {
  const artist = artistEntry("fallback-band", "Fallback Band");
  const release = (
    groupId: string,
    primaryType: string,
    secondaryTypes: string[],
    date: string,
  ) => ({
    id: `${groupId}-release`,
    status: "Official",
    date,
    "release-group": {
      id: groupId,
      title: "Fallback Song",
      "primary-type": primaryType,
      "secondary-types": secondaryTypes,
    },
    "artist-credit": [{ name: artist.name, artist: { id: artist.id, name: artist.name } }],
  });
  stubMetadata(t, (path: string) => {
    if (path === "/v1/search/track") return { tracks: [] };
    if (path === `/v1/artist/${artist.id}`) return { ...artist, albums: [] };
    if (path === "/ws/2/recording")
      return {
        recordings: [
          {
            title: "Fallback Song",
            releases: [
              release("live-early", "Album", ["Live"], "2012-01-01"),
              release("studio", "Album", [], "2014-01-01"),
            ],
          },
        ],
      };
    return null;
  });
  const { findTrackReleaseGroup } =
    await import("../../backend/services/apiClients/crossProvider.ts");

  const found = await findTrackReleaseGroup({
    artistMbid: artist.id,
    artistName: artist.name,
    trackName: "Fallback Song",
    albumName: "",
  });

  assert.equal(found, "studio");
});

test("a download takes the album of its title that lists the song, over the album the job named or the artist's first album of that title", async (t) => {
  const weezer = artistEntry("weezer", "Weezer");
  const albums = {
    blue: albumEntry("blue", "Weezer", weezer, ["My Name Is Jonas", "Buddy Holly"]),
    teal: albumEntry("teal", "Weezer", weezer, ["Africa", "Everybody Wants to Rule the World"]),
    records: albumEntry("records", "Records", weezer),
  };
  const deluxe = albumEntry("teal-deluxe", "Weezer", weezer, [
    "Africa",
    "Everybody Wants to Rule the World",
    "Billie Jean",
  ]);
  assert.ok(albums.teal.releases != null);
  assert.ok(deluxe.releases != null);
  albums.teal.releases.push(
    { ...requireFixture(albums.teal.releases[0]), id: "teal-vinyl" },
    requireFixture(deluxe.releases[0]),
  );
  stubMetadata(t, (path: string, params) => {
    if (path === "/v1/search/album") {
      return {
        albums: Object.values(albums)
          .filter((album) => album.title === params.q)
          .map(({ releases, ...album }) => album),
      };
    }
    if (path === "/v1/artist/weezer") {
      return {
        ...weezer,
        albums: [
          { id: "blue", title: "Weezer", type: "Album" },
          { id: "teal", title: "Weezer", type: "Album" },
        ],
      };
    }
    return (
      Object.values(albums).find((album) => album.id === path.replace("/v1/album/", "")) || null
    );
  });

  const resolved = await resolveTrackSearchContext({
    artistName: "Weezer",
    artistMbid: "weezer",
    trackName: "Africa",
    albumName: "Weezer",
    albumMbid: "blue",
  });
  assert.equal(resolved.albumMbid, "teal");
  assert.equal(resolved.trackMbid, "teal-1");
  assert.equal(resolved.trackNumber, 1);

  const complete = await resolveTrackSearchContext({
    artistName: "Weezer",
    artistMbid: "weezer",
    artistAliases: ["Weezer"],
    trackName: "Africa",
    albumName: "Weezer",
    albumMbid: "blue",
    releaseMbid: "blue-release",
    trackMbid: "blue-1",
    durationMs: 200000,
    trackNumber: 1,
    albumTrackTitles: ["Africa"],
  });
  assert.equal(complete.albumMbid, "teal");
  assert.equal(complete.releaseMbid, "teal-release");

  const unplaced = await resolveTrackSearchContext({
    ...complete,
    albumName: "Records",
    albumMbid: null,
    trackName: "Records",
    trackMbid: null,
  });
  assert.equal(unplaced.albumMbid, "records");
  assert.equal(unplaced.releaseMbid, null);
  const dropped = await resolveTrackSearchContext({
    ...complete,
    artistMbid: "weezer",
    albumName: null,
    albumMbid: null,
    trackMbid: null,
    albumTrackTitles: [],
  });
  assert.equal(dropped.albumMbid, null);
  assert.equal(dropped.releaseMbid, null);
  assert.equal(complete.trackMbid, "teal-1");
  assert.deepEqual(complete.albumTrackTitles, ["Africa", "Everybody Wants to Rule the World"]);

  const unsearched = await resolveTrackSearchContext({
    artistName: "Weezer",
    artistMbid: "weezer",
    trackName: "Everybody Wants to Rule the World",
    albumName: "Weezer (Teal Album)",
  });
  assert.equal(unsearched.albumMbid, "teal");

  const bonus = await resolveTrackSearchContext({
    artistName: "Weezer",
    artistMbid: "weezer",
    trackName: "Billie Jean",
    albumName: "Weezer",
  });
  assert.equal(bonus.albumMbid, "teal");
  assert.equal(bonus.trackMbid, "teal-deluxe-3");
  assert.equal(bonus.trackNumber, 3);

  const single = await resolveTrackSearchContext({
    artistName: "Weezer",
    trackName: "Records",
    albumName: "Records",
  });
  assert.equal(single.albumMbid, "records");
});

test("a download takes the album of its title from the year it names, when the artist has two of that title", async (t) => {
  const band = artistEntry("hits-band", "Hits Band");
  const albums = {
    "old-hits": {
      ...albumEntry("old-hits", "Greatest Hits", band, ["Africa"]),
      releaseDate: "1999-05-01",
    },
    "new-hits": {
      ...albumEntry("new-hits", "Greatest Hits", band, ["Africa"]),
      releaseDate: "2005-05-01",
    },
  };
  const fetched: string[] = [];
  stubMetadata(t, (path: string) => {
    if (path === "/v1/search/album") return { albums: [] };
    if (path === "/ws/2/release-group") return { "release-groups": [] };
    if (path === "/v1/artist/hits-band") {
      return {
        ...band,
        albums: [
          { id: "old-hits", title: "Greatest Hits", type: "Album", firstReleaseDate: "1999-05-01" },
          { id: "new-hits", title: "Greatest Hits", type: "Album", firstReleaseDate: "2005-05-01" },
          { id: "other-album", title: "Another Record", type: "Album" },
        ],
      };
    }
    fetched.push(path);
    return (
      Object.values(albums).find((album) => album.id === path.replace("/v1/album/", "")) || null
    );
  });

  const resolved = await resolveTrackSearchContext({
    artistName: "Hits Band",
    artistMbid: "hits-band",
    trackName: "Africa",
    albumName: "Greatest Hits",
    releaseYear: "2005",
  });
  assert.equal(resolved.albumMbid, "new-hits");
  assert.deepEqual(fetched, ["/v1/album/new-hits"]);
});

const editionAlbum = () => {
  const band = artistEntry("edition-band", "Edition Band");
  const song = (
    title: string,
    recordingId: string,
    trackPosition: number,
    durationMs: number,
    extra: { oldRecordingIds?: string[] } = {},
  ) => ({
    id: `${recordingId}-${trackPosition}`,
    title,
    recordingId,
    trackPosition,
    mediumNumber: 1,
    durationMs,
    ...extra,
  });
  return {
    id: "edition-album",
    title: "Edition Album",
    type: "Album",
    artistId: band.id,
    artists: [band],
    releases: [
      {
        id: "edition-standard",
        status: "Official",
        tracks: [
          song("Opener", "opener", 1, 200000, { oldRecordingIds: ["opener-merged"] }),
          song("Middle", "middle", 2, 210000),
        ],
      },
      {
        id: "edition-reissue",
        status: "Official",
        tracks: [song("Opener", "opener", 1, 200000), song("Middle", "middle", 2, 210000)],
      },
      {
        id: "edition-deluxe",
        status: "Official",
        tracks: [
          song("Bonus Intro", "intro", 1, 60000),
          song("Opener", "opener", 2, 201000),
          song("Middle", "middle", 3, 211000),
          song("Middle (Acoustic)", "middle-acoustic", 4, 190000),
        ],
      },
    ],
  };
};

test("a track's tracklist, place, and length all come from the edition its release ID pins, and a pin without the track stays", async (t) => {
  const album = editionAlbum();
  stubMetadata(t, (path) => (path === "/v1/album/edition-album" ? album : null));
  const resolved = await resolveTrackSearchContext({
    artistName: "Edition Band",
    artistMbid: "edition-band",
    artistAliases: ["Edition Band"],
    trackName: "Middle",
    albumName: "Edition Album",
    albumMbid: "edition-album",
    releaseMbid: "edition-deluxe",
    trackMbid: "middle",
    durationMs: 210000,
    trackNumber: 2,
    albumTrackTitles: ["Opener", "Middle"],
  });
  assert.equal(resolved.releaseMbid, "edition-deluxe");
  assert.deepEqual(resolved.albumTrackTitles, [
    "Bonus Intro",
    "Opener",
    "Middle",
    "Middle (Acoustic)",
  ]);
  assert.equal(resolved.albumTrackCount, 4);
  assert.equal(resolved.trackNumber, 3);
  assert.equal(resolved.durationMs, 211000);

  for (const releaseMbid of ["edition-standard", "EDITION-STANDARD"]) {
    const unplaced = await resolveTrackSearchContext({
      artistName: "Edition Band",
      artistMbid: "edition-band",
      trackName: "Middle (Acoustic)",
      albumName: "Edition Album",
      albumMbid: "edition-album",
      releaseMbid,
    });
    assert.equal(unplaced.releaseMbid, releaseMbid);
  }
});

test("a track that names only its release and album title is searched on that release", async (t) => {
  const album = editionAlbum();
  stubMetadata(t, (path) => {
    if (path === "/v1/search/album")
      return {
        albums: [
          {
            id: album.id,
            title: album.title,
            type: "Album",
            artistId: album.artistId,
            artistName: album.artists[0]?.name ?? "",
          },
        ],
      };
    return path === "/v1/album/edition-album" ? album : null;
  });
  const resolved = await resolveTrackSearchContext({
    artistName: "Edition Band",
    trackName: "Middle",
    albumName: "Edition Album",
    releaseMbid: "edition-deluxe",
  });
  assert.equal(resolved.albumMbid, "edition-album");
  assert.equal(resolved.releaseMbid, "edition-deluxe");
  assert.equal(resolved.trackNumber, 3);
  assert.equal(resolved.durationMs, 211000);
});

test("an album ID the metadata provider does not know is replaced by the album its title names", async (t) => {
  const album = editionAlbum();
  stubMetadata(t, (path) => {
    if (path === "/v1/search/album")
      return {
        albums: [
          {
            id: album.id,
            title: album.title,
            type: "Album",
            artistId: album.artistId,
            artistName: album.artists[0]?.name ?? "",
          },
        ],
      };
    if (path === "/v1/album/edition-deluxe")
      throw Object.assign(new Error("Not Found"), { response: { status: 404 } });
    return path === "/v1/album/edition-album" ? album : null;
  });
  const resolved = await resolveTrackSearchContext({
    artistName: "Edition Band",
    trackName: "Middle",
    albumName: "Edition Album",
    albumMbid: "edition-deluxe",
  });
  assert.equal(resolved.albumMbid, "edition-album");
  assert.equal(resolved.trackNumber, 2);
});

test("an album ID is kept while the metadata provider is down, and its release is read once it is back", async (t) => {
  const album = { ...editionAlbum(), id: "outage-album" };
  let down = true;
  stubMetadata(t, (path: string) => {
    if (down && path.startsWith("/v1/album/"))
      throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    return path === "/v1/album/outage-album" ? album : null;
  });
  const track = {
    artistName: "Edition Band",
    artistMbid: "edition-band",
    artistAliases: ["Edition Band"],
    trackName: "Middle",
    albumName: "Edition Album",
    albumMbid: "outage-album",
    releaseMbid: "edition-deluxe",
    trackMbid: "middle",
    durationMs: 211000,
    trackNumber: 3,
    albumTrackTitles: ["Bonus Intro", "Opener", "Middle", "Middle (Acoustic)"],
  };
  const during = await resolveTrackSearchContext(track);
  assert.equal(during.albumMbid, "outage-album");
  assert.equal(during.releaseMbid, "edition-deluxe");

  down = false;
  clearReleaseManifests();
  const after = await resolveTrackSearchContext(track);
  assert.equal(after.releaseMbid, "edition-deluxe");
  assert.equal(after.trackMbid, "middle");
});

test("a fallback outage keeps known album and edition IDs without trusting an unverified recording", async (t) => {
  const albumMbid = "11111111-1111-4111-8111-111111111111";
  const publishedMbid = "99999999-9999-4999-8999-999999999999";
  const releaseMbid = "22222222-2222-4222-8222-222222222222";
  const trackMbid = "33333333-3333-4333-8333-333333333333";
  const paths: string[] = [];
  let mirrorAvailable = false;
  stubMetadata(t, (path) => {
    paths.push(path);
    if (mirrorAvailable && path === `/v1/album/${albumMbid}`) {
      return { ...editionAlbum(), id: albumMbid };
    }
    if (path === `/v1/album/${publishedMbid}`) {
      return {
        id: publishedMbid,
        title: "Edition Album",
        artists: [{ id: "edition-band", name: "Edition Band" }],
      };
    }
    const status = path === `/v1/album/${albumMbid}` ? 404 : 502;
    throw Object.assign(new Error("Metadata request failed"), { response: { status } });
  });
  const track = {
    artistName: "Edition Band",
    artistMbid: "edition-band",
    artistAliases: ["Edition Band"],
    trackName: "Middle",
    albumName: "Edition Album",
    albumMbid,
    releaseMbid,
    trackMbid,
    durationMs: 211000,
    trackNumber: 3,
    albumTrackTitles: ["Bonus Intro", "Opener", "Middle"],
  };

  for (const candidate of [track, { ...track, albumTrackTitles: [] }]) {
    const resolved = await resolveTrackSearchContext(candidate);
    assert.equal(resolved.metadataUnreachable, true);
    assert.deepEqual(
      [resolved.albumMbid, resolved.releaseMbid, resolved.trackMbid],
      [albumMbid, releaseMbid, null],
    );
  }
  assert.deepEqual(paths, [`/v1/album/${albumMbid}`, `/ws/2/release-group/${albumMbid}`]);
  const browseOutage = await resolveTrackSearchContext({ ...track, albumMbid: publishedMbid });
  assert.equal(browseOutage.metadataUnreachable, true);
  assert.equal(browseOutage.albumMbid, publishedMbid);
  assert.equal(browseOutage.releaseMbid, releaseMbid);
  assert.equal(paths.at(-1), "/ws/2/release");

  const now = Date.now();
  const previousRequestCount = paths.length;
  await dbOps.setMetadataResponseAsync(`https://brainzmash.example.test/v1/album/${albumMbid}:{}`, {
    value: { ...editionAlbum(), id: albumMbid },
    freshUntil: now + 60_000,
    staleUntil: now + 60_000,
  });
  assert.equal((await getAlbumByMbid(albumMbid)).id, albumMbid);
  assert.equal(paths.length, previousRequestCount);

  mirrorAvailable = true;
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      ...settings.integrations,
      metadata: { ...settings.integrations.metadata, baseUrl: "https://other-mirror.example.test" },
    },
  });
  const recovered = await resolveTrackSearchContext(track);
  assert.equal(recovered.metadataUnreachable, undefined);
  assert.equal(recovered.albumMbid, albumMbid);
  assert.equal(paths.at(-1), `/v1/album/${albumMbid}`);
});

test("a merged recording ID is repaired to the current recording and kept as its alias", async (t) => {
  const album = editionAlbum();
  stubMetadata(t, (path) => (path === "/v1/album/edition-album" ? album : null));
  const resolved = await resolveTrackSearchContext({
    artistName: "Edition Band",
    artistMbid: "edition-band",
    artistAliases: ["Edition Band"],
    trackName: "Opener",
    albumName: "Edition Album",
    albumMbid: "edition-album",
    trackMbid: "opener-merged",
    durationMs: 200000,
    trackNumber: 1,
    albumTrackTitles: ["Opener", "Middle"],
  });
  assert.equal(resolved.trackMbid, "opener");
  assert.deepEqual(resolved.recordingMbidAliases, ["opener-merged"]);
  assert.equal(resolved.releaseMbid, "edition-standard");

  album.releases.push({
    id: "edition-single",
    status: "Official",
    tracks: [
      {
        id: "middle-single",
        title: "Middle",
        recordingId: "middle",
        trackPosition: 1,
        mediumNumber: 1,
        durationMs: 210000,
      },
    ],
  });
  const unplaced = await resolveTrackSearchContext({
    artistName: "Edition Band",
    artistMbid: "edition-band",
    artistAliases: ["Edition Band"],
    trackName: "Opener",
    albumName: "Edition Album",
    albumMbid: "edition-album",
    releaseMbid: "edition-single",
    trackMbid: "opener-merged",
    durationMs: 200000,
    trackNumber: 1,
    albumTrackTitles: ["Middle"],
  });
  assert.equal(unplaced.trackMbid, "opener");
  assert.deepEqual(unplaced.recordingMbidAliases, ["opener-merged"]);
});

test("a song's other version never stands in for it on the album", async (t) => {
  const album = editionAlbum();
  stubMetadata(t, (path) => (path === "/v1/album/edition-album" ? album : null));
  const resolved = await resolveTrackSearchContext({
    artistName: "Edition Band",
    artistMbid: "edition-band",
    artistAliases: ["Edition Band"],
    trackName: "Middle (Acoustic)",
    albumName: "Edition Album",
    albumMbid: "edition-album",
  });
  assert.equal(resolved.trackMbid, "middle-acoustic");
  assert.equal(resolved.trackNumber, 4);
  assert.equal(resolved.releaseMbid, "edition-deluxe");
});

test("an album that lists the track's recording is the track's album whatever the source calls it, and the job takes its title", async (t) => {
  const band = artistEntry("reissue-band", "Reissue Band");
  const studio = {
    ...albumEntry("studio", "Clear Computer", band, ["Opening", "Karma"]),
    releaseDate: "1997-05-21",
  };
  const hits = albumEntry("hits", "Greatest Hits", band, ["Karma"]);
  stubMetadata(t, (path) => {
    if (path === "/v1/search/album") return { albums: [albumEntry("hits", "Greatest Hits", band)] };
    if (path === "/v1/album/studio") return studio;
    if (path === "/v1/album/hits") return hits;
    return null;
  });
  const track = {
    artistName: "Reissue Band",
    artistMbid: "reissue-band",
    trackName: "Karma",
    albumName: "Greatest Hits",
    albumMbid: "studio",
    trackMbid: "studio-2",
    releaseYear: "2017",
  };

  const listed = await resolveTrackSearchContext(track);
  assert.equal(listed.albumMbid, "studio");
  assert.equal(listed.albumName, "Clear Computer");
  assert.equal(listed.releaseYear, "1997");
  assert.equal(listed.trackMbid, "studio-2");
  assert.equal(listed.trackNumber, 2);
  assert.deepEqual(listed.albumTrackTitles, ["Opening", "Karma"]);

  const unlisted = await resolveTrackSearchContext({ ...track, trackMbid: "hits-1" });
  assert.equal(unlisted.albumMbid, "hits");
  assert.equal(unlisted.albumName, "Greatest Hits");
});

test("a download named for another album leaves a Various Artists compilation that also lists the recording", async (t) => {
  const tameImpala = artistEntry("tame-impala", "Tame Impala");
  const various = artistEntry(VARIOUS_ARTISTS_MBID, "Various Artists");
  const dracula = (trackPosition: number) => ({
    id: `dracula-track-${trackPosition}`,
    recordingId: "dracula-recording",
    title: "Dracula",
    trackPosition,
    mediumNumber: 1,
    durationMs: 214000,
  });
  const release = (id: string, tracks: ReturnType<typeof dracula>[]) => ({
    id,
    status: "Official",
    tracks,
  });
  const compilation = {
    id: "now-123",
    title: "Now That's What I Call Music! 123",
    type: "Album",
    artistId: various.id,
    artists: [various, tameImpala],
    releases: [release("now-123-release", [dracula(7)])],
  };
  const album = {
    id: "deadbeat",
    title: "Deadbeat",
    type: "Album",
    artistId: tameImpala.id,
    artists: [tameImpala],
    releases: [release("deadbeat-release", [dracula(1)])],
  };
  stubMetadata(t, (path) => {
    if (path === `/v1/artist/${tameImpala.id}`) {
      return {
        ...tameImpala,
        albums: [
          {
            id: "deadbeat",
            title: "Deadbeat",
            type: "Album",
            secondaryTypes: [],
            firstReleaseDate: "2025-10-17",
          },
        ],
      };
    }
    if (path === "/v1/search/album") return { albums: [] };
    if (path === "/v1/album/now-123") return compilation;
    if (path === "/v1/album/deadbeat") return album;
    return null;
  });

  const resolved = await resolveTrackSearchContext({
    artistName: "Tame Impala",
    artistMbid: tameImpala.id,
    trackName: "Dracula",
    albumName: "Deadbeat",
    albumMbid: "now-123",
    trackMbid: "dracula-recording",
    durationMs: 214000,
  });

  assert.equal(resolved.albumMbid, "deadbeat");
  assert.equal(resolved.albumName, "Deadbeat");
  assert.equal(resolved.trackMbid, "dracula-recording");
  assert.equal(resolved.trackNumber, 1);
  assert.deepEqual(resolved.albumTrackTitles, ["Dracula"]);
});

test("a download named for another album leaves a compilation credited to the artist", async (t) => {
  const band = artistEntry("compilation-band", "Compilation Band");
  const studio = albumEntry("studio", "Clear Computer", band, ["Opening", "Karma"]);
  const hits = {
    ...albumEntry("hits", "Greatest Hits", band, ["Karma"]),
    secondaryTypes: ["Compilation"],
  };
  stubMetadata(t, (path) => {
    if (path === `/v1/artist/${band.id}`) {
      return {
        ...band,
        albums: [
          {
            id: "studio",
            title: "Clear Computer",
            type: "Album",
            secondaryTypes: [],
            firstReleaseDate: "1997-05-21",
          },
          {
            id: "hits",
            title: "Greatest Hits",
            type: "Album",
            secondaryTypes: ["Compilation"],
            firstReleaseDate: "2005-01-01",
          },
        ],
      };
    }
    if (path === "/v1/search/album") return { albums: [] };
    if (path === "/v1/album/hits") return hits;
    if (path === "/v1/album/studio") return studio;
    return null;
  });

  const resolved = await resolveTrackSearchContext({
    artistName: "Compilation Band",
    artistMbid: band.id,
    trackName: "Karma",
    albumName: "Clear Computer",
    albumMbid: "hits",
    trackMbid: "hits-1",
    durationMs: 200000,
  });

  assert.equal(resolved.albumMbid, "studio");
  assert.equal(resolved.albumName, "Clear Computer");
  assert.equal(resolved.trackMbid, "studio-2");
  assert.equal(resolved.trackNumber, 2);
});

test("a download named for the studio album leaves a live release that also lists the recording", async (t) => {
  const band = artistEntry("live-band", "Live Band");
  const song = (id: string) => ({
    id: `${id}-track`,
    recordingId: "live-recording",
    title: "Live Song",
    trackPosition: 1,
    mediumNumber: 1,
    durationMs: 180000,
  });
  const live = {
    id: "live-at-somewhere",
    title: "Live at Somewhere",
    type: "Album",
    secondaryTypes: ["Live"],
    artistId: band.id,
    artists: [band],
    releases: [{ id: "live-release", status: "Official", tracks: [song("live")] }],
  };
  const studio = {
    id: "studio-album",
    title: "Studio Album",
    type: "Album",
    secondaryTypes: [],
    artistId: band.id,
    artists: [band],
    releases: [{ id: "studio-release", status: "Official", tracks: [song("studio")] }],
  };
  stubMetadata(t, (path) => {
    if (path === `/v1/artist/${band.id}`) {
      return {
        ...band,
        albums: [
          {
            id: "studio-album",
            title: "Studio Album",
            type: "Album",
            secondaryTypes: [],
            firstReleaseDate: "2020-01-01",
          },
          {
            id: "live-at-somewhere",
            title: "Live at Somewhere",
            type: "Album",
            secondaryTypes: ["Live"],
            firstReleaseDate: "2021-01-01",
          },
        ],
      };
    }
    if (path === "/v1/search/album") return { albums: [] };
    if (path === "/v1/album/live-at-somewhere") return live;
    if (path === "/v1/album/studio-album") return studio;
    return null;
  });

  const resolved = await resolveTrackSearchContext({
    artistName: "Live Band",
    artistMbid: band.id,
    trackName: "Live Song",
    albumName: "Studio Album",
    albumMbid: "live-at-somewhere",
    trackMbid: "live-recording",
    durationMs: 180000,
  });

  assert.equal(resolved.albumMbid, "studio-album");
  assert.equal(resolved.albumName, "Studio Album");
  assert.equal(resolved.trackMbid, "live-recording");
});

const vaCompilation = (
  id: string,
  title: string,
  artist: ReturnType<typeof artistEntry>,
  track: { title: string; recordingId: string },
) => {
  const various = artistEntry(VARIOUS_ARTISTS_MBID, "Various Artists");
  return {
    id,
    title,
    type: "Album",
    artistId: various.id,
    artists: [various, artist],
    releases: [
      {
        id: `${id}-release`,
        status: "Official",
        tracks: [
          {
            id: `${track.recordingId}-track`,
            recordingId: track.recordingId,
            title: track.title,
            trackPosition: 7,
            mediumNumber: 1,
            durationMs: 214000,
          },
        ],
      },
    ],
  };
};

test("a download keeps the recording ID a compilation verified when the source album cannot be found", async (t) => {
  const band = artistEntry("lost-band", "Lost Band");
  const compilation = vaCompilation("lost-hits", "Lost Hits 2025", band, {
    title: "Lost Song",
    recordingId: "lost-recording",
  });
  stubMetadata(t, (path) => {
    if (path === `/v1/artist/${band.id}`) return { ...band, albums: [] };
    if (path === "/v1/search/album") return { albums: [] };
    if (path === "/ws/2/release-group") return { "release-groups": [] };
    if (path === "/v1/album/lost-hits") return compilation;
    return null;
  });

  const resolved = await resolveTrackSearchContext({
    artistName: "Lost Band",
    artistMbid: band.id,
    trackName: "Lost Song",
    albumName: "Lost Album",
    albumMbid: "lost-hits",
    trackMbid: "lost-recording",
    durationMs: 214000,
  });

  assert.equal(resolved.albumMbid, null);
  assert.equal(resolved.albumName, "Lost Album");
  assert.equal(resolved.trackMbid, "lost-recording");
  assert.equal(resolved.metadataUnreachable, undefined);
});

test("a download keeps the recording ID a compilation verified when the source album has no tracklist", async (t) => {
  const artist = artistEntry("single-band", "Single Band");
  const compilation = vaCompilation("single-hits", "Single Hits 2025", artist, {
    title: "Single Song",
    recordingId: "single-recording",
  });
  const single = {
    id: "single-song-single",
    title: "Single Song",
    type: "Single",
    artistId: artist.id,
    artists: [artist],
    releases: [],
  };
  stubMetadata(t, (path) => {
    if (path === `/v1/artist/${artist.id}`) {
      return {
        ...artist,
        albums: [
          {
            id: "single-song-single",
            title: "Single Song",
            type: "Single",
            secondaryTypes: [],
            firstReleaseDate: "2025-09-12",
          },
        ],
      };
    }
    if (path === "/v1/search/album") return { albums: [] };
    if (path === "/v1/album/single-hits") return compilation;
    if (path === "/v1/album/single-song-single") return single;
    return null;
  });

  const resolved = await resolveTrackSearchContext({
    artistName: "Single Band",
    artistMbid: artist.id,
    trackName: "Single Song",
    albumName: "Single Song",
    albumMbid: "single-hits",
    trackMbid: "single-recording",
    durationMs: 214000,
  });

  assert.equal(resolved.albumMbid, "single-song-single");
  assert.equal(resolved.albumName, "Single Song");
  assert.equal(resolved.trackMbid, "single-recording");
});

const deezerSong = (title: string, duration?: number, artist = "Artist") => ({
  id: 1,
  title,
  duration,
  artist: { name: artist },
});

test("a Deezer length counts only when artist, title, numbers, and version all agree", () => {
  const pick = (trackName: string, candidate: ReturnType<typeof deezerSong>) =>
    pickDeezerTrackLength([candidate], { artistName: "Artist", trackName });
  assert.equal(pick("Song", deezerSong("Song", 201)), 201000);
  assert.equal(pick("Song", deezerSong("Song - 2011 Remaster", 201)), 201000);
  const longTitle = "The Ballad of the Endless Summer Night Pt. 2";
  assert.equal(pick(longTitle, deezerSong(longTitle.replace("2", "3"), 201)), null);
  assert.equal(
    pick(longTitle.replace("2", "II"), deezerSong(longTitle.replace("2", "III"), 201)),
    null,
  );
  assert.equal(pick("Song", deezerSong("Song (Live)", 201)), null);
  assert.equal(
    pick("Song (Live at Wembley 1986)", deezerSong("Song (Live at Wembley 1992)", 201)),
    null,
  );
  assert.equal(
    pick(
      "Song (Live at Wembley 1986)",
      deezerSong("Song (Live at Wembley 1986) - 2011 Remaster", 201),
    ),
    201000,
  );
  assert.equal(
    pick(
      "Song (Live at Wembley 1986)",
      deezerSong("Song (2011 Remaster) (Live at Wembley 1986)", 201),
    ),
    201000,
  );
  assert.equal(
    pick(
      "Song (Live at Wembley 1986 feat. Guest)",
      deezerSong("Song (Live at Wembley 1992 feat. Guest)", 201),
    ),
    null,
  );
  assert.equal(
    pick(
      "Song - Live at Wembley 1986",
      deezerSong("Song - 2011 Remaster - Live at Wembley 1986", 201),
    ),
    201000,
  );
  assert.equal(
    pick(
      "Song (Live at Wembley 1986)",
      deezerSong("Song - 2011 Remaster (Live at Wembley 1986)", 201),
    ),
    201000,
  );
  assert.equal(
    pick(
      "Song feat. Guest (Live at Wembley 1986)",
      deezerSong("Song feat. Guest (Live at Wembley 1992)", 201),
    ),
    null,
  );
  assert.equal(pick("Song (feat. 2 Chainz)", deezerSong("Song", 201)), 201000);
  assert.equal(pick("Song - feat. 2 Chainz", deezerSong("Song", 201)), 201000);
  assert.equal(
    pick(
      "Song (Part 2) - Live at Wembley 1986",
      deezerSong("Song, Part 2 - Live at Wembley 1986", 201),
    ),
    201000,
  );
  assert.equal(pick("Song", deezerSong("Song (Remix)", 201)), null);
  assert.equal(pick("Song", deezerSong("Another Tune", 201)), null);
  assert.equal(pick("Song", deezerSong("Song", 201, "Other Artist")), null);
  assert.equal(pick("Song", deezerSong("Song")), null);
  assert.equal(pick("Song", deezerSong("Song", 0)), null);
  assert.equal(
    pickDeezerTrackLength([deezerSong("Song (Live)", 250), deezerSong("Song", 201, "Alias")], {
      artistName: "Artist",
      artistAliases: ["Alias"],
      trackName: "Song",
    }),
    201000,
  );
});

test("a compilation track's Deezer length comes from its own artist, not from a Various Artists copy", async (t) => {
  clearDeezerCaches();
  const asked: unknown[] = [];
  stubMetadata(t, (path, params) => {
    if (path !== "/search/track") return null;
    asked.push(params.q);
    return {
      data: [deezerSong("Song", 250, "Various Artists"), deezerSong("Song", 201, "Justice")],
    };
  });
  const resolved = await resolveTrackSearchContext({
    artistName: "Various Artists",
    trackName: "Song",
    artistAliases: ["Justice"],
  });
  assert.deepEqual([asked, resolved.durationMs], [["Justice Song"], 201000]);
});

test("a track with no length takes it from a confident Deezer match", async (t) => {
  clearDeezerCaches();
  let found = deezerSong("Song", 201);
  stubMetadata(t, (path) => (path === "/search/track" ? { data: [found] } : null));
  const track = { artistName: "Artist", trackName: "Song" };

  assert.equal((await resolveTrackSearchContext(track)).durationMs, 201000);

  clearDeezerCaches();
  found = deezerSong("Song (Live)", 250);
  assert.equal((await resolveTrackSearchContext(track)).durationMs, null);
});

test("a track that has a length never asks Deezer for one", async (t) => {
  clearDeezerCaches();
  const asked: string[] = [];
  stubMetadata(t, (path) => {
    asked.push(path);
    return path === "/search/track" ? { data: [deezerSong("Song", 201)] } : null;
  });

  const resolved = await resolveTrackSearchContext({
    artistName: "Artist",
    trackName: "Song",
    durationMs: 180000,
  });

  assert.equal(resolved.durationMs, 180000);
  assert.ok(!asked.includes("/search/track"));
});

test("a failing Deezer search leaves the track without a length", async (t) => {
  clearDeezerCaches();
  let asked = 0;
  stubMetadata(t, (path) => {
    if (path !== "/search/track") return null;
    asked += 1;
    throw new Error("Deezer is down");
  });

  const resolved = await resolveTrackSearchContext({ artistName: "Artist", trackName: "Song" });

  assert.equal(asked > 0, true);
  assert.equal(resolved.durationMs, null);
  assert.equal(resolved.metadataUnreachable, undefined);
});

test("a compilation track takes its own artist's names, whatever an earlier search stored for it", async (t) => {
  const various = {
    ...artistEntry(VARIOUS_ARTISTS_MBID, "Various Artists"),
    aliases: ["(Karaoke) Various Artists", "V.V.A.A."],
  };
  const compilation = {
    ...albumEntry("game", "Game Album", various, ["Starting from Zero", "Interlude"]),
    artists: [various, { ...artistEntry("justice", "Justice"), aliases: ["JUST†CE"] }],
  };
  const [release] = compilation.releases ?? [];
  assert.ok(release);
  const releases = [
    {
      ...release,
      tracks: release.tracks.map((track, index) => ({
        ...track,
        artistId: index === 0 ? "justice" : VARIOUS_ARTISTS_MBID,
      })),
    },
  ];
  stubMetadata(t, (path) => {
    if (path === "/v1/album/game") return { ...compilation, releases };
    if (path === `/v1/artist/${VARIOUS_ARTISTS_MBID}`) return various;
    return null;
  });
  const track = {
    artistName: "Various Artists",
    artistMbid: VARIOUS_ARTISTS_MBID,
    trackName: "Starting from Zero",
    trackMbid: "game-1",
    albumName: "Game Album",
    albumMbid: "game",
  };
  const placed = {
    durationMs: 200000,
    trackNumber: 1,
    albumTrackTitles: ["Starting from Zero", "Interlude"],
  };
  const interlude = { trackName: "Interlude", trackMbid: "game-2" };
  for (const [stored, expected] of [
    [{}, ["Justice", "JUST†CE"]],
    [{ artistAliases: various.aliases }, ["Justice", "JUST†CE"]],
    [{ ...placed, artistAliases: various.aliases }, ["Justice", "JUST†CE"]],
    [{ artistName: "Justice", artistAliases: various.aliases }, ["Justice", "JUST†CE"]],
    [
      { artistAliases: ["Justice", "Justice Live Band"] },
      ["Justice", "JUST†CE", "Justice Live Band"],
    ],
    [{ artistAliases: ["Just Ice"] }, ["Justice", "JUST†CE", "Just Ice"]],
    [{ ...interlude, artistAliases: various.aliases }, []],
    [{ ...interlude, artistAliases: ["Someone"] }, ["Someone"]],
    [interlude, []],
    [{ albumMbid: null, albumName: null, trackMbid: null }, []],
  ] as const) {
    const resolved = await resolveTrackSearchContext({
      ...track,
      ...stored,
      artistAliases: "artistAliases" in stored ? [...stored.artistAliases] : [],
      albumTrackTitles: "albumTrackTitles" in stored ? [...stored.albumTrackTitles] : [],
    });
    assert.deepEqual(resolved.artistAliases, expected, JSON.stringify(stored));
  }
  const credited = releases.map((entry) => ({
    ...entry,
    tracks: entry.tracks.map((listed) => ({
      ...listed,
      credits: [
        { id: "justice", name: "Just!ce", joinPhrase: " feat. " },
        { id: "michael-mcdonald", name: "Michael McDonald", joinPhrase: "" },
      ],
    })),
  }));
  vi.restoreAllMocks();
  stubMetadata(t, (path) =>
    path === "/v1/album/game-credited"
      ? { ...compilation, id: "game-credited", releases: credited }
      : null,
  );
  const resolved = await resolveTrackSearchContext({ ...track, albumMbid: "game-credited" });
  assert.deepEqual(resolved.artistAliases, ["Just!ce", "Justice", "JUST†CE"]);
});

test("an album the catalogue names for a song stays when the source names one of its editions", async (t) => {
  // Spotify names the Legacy Collection edition, with the label in front; on MusicBrainz it is an
  // edition of the Various Artists soundtrack, which carries a recording the ISRC identified.
  const chorus = artistEntry("chorus-of-pocahontas", "The Chorus of Pocahontas");
  const searched = vi.fn();
  stubMetadata(t, (path) => {
    if (path === "/v1/album/pocahontas")
      return {
        id: "pocahontas",
        title: "Pocahontas: An Original Walt Disney Records Soundtrack",
        artistId: VARIOUS_ARTISTS_MBID,
        artists: [{ id: VARIOUS_ARTISTS_MBID, name: "Various Artists" }],
        releaseDate: "1995-05-30",
        releases: [
          {
            id: "legacy-release",
            title: "The Legacy Collection: Pocahontas",
            status: "Official",
            releaseDate: "2015-06-23",
            tracks: [
              {
                title: "Steady as the Beating Drum",
                trackPosition: 2,
                mediumNumber: 1,
                durationMs: 123000,
                recordingId: "legacy-steady",
                artistId: chorus.id,
              },
            ],
          },
        ],
      };
    if (path.startsWith("/v1/search") || path.startsWith("/ws/2/")) searched(path);
    return null;
  });

  const resolved = await resolveTrackSearchContext({
    artistName: "Chorus - Pocahontas",
    artistMbid: chorus.id,
    trackName: "Steady as the Beating Drum - Main Title",
    albumName: "Walt Disney Records The Legacy Collection: Pocahontas",
    albumMbid: "pocahontas",
    trackMbid: "legacy-steady",
    durationMs: 123000,
  });

  assert.equal(resolved.albumMbid, "pocahontas");
  assert.equal(resolved.trackMbid, "legacy-steady");
  assert.equal(searched.mock.calls.length, 0, "no album search was needed");
});

test("symbol-only album titles follow a renamed recording at the same position", async (t) => {
  const symbols = ["🌈", "👋", "*✧", "❍"];
  const tracks = ["Spectrum", "A Wave", "Alien Choir", "Orbit"].map((title, i) => ({
    title,
    trackPosition: i + 1,
    mediumNumber: 1,
    durationMs: 153000,
    recordingId: "rec" + i,
  }));
  stubMetadata(t, (path) =>
    path === "/v1/album/symbols"
      ? {
          id: "symbols",
          title: "Album",
          artistId: "band",
          artists: [{ id: "band", name: "Band" }],
          releases: [{ id: "edition", status: "Official", tracks }],
        }
      : null,
  );
  const request = {
    artistName: "Band",
    artistMbid: "band",
    albumName: "Album",
    albumMbid: "symbols",
    releaseMbid: "edition",
    durationMs: 153000,
    albumTrackTitles: symbols,
    discNumber: 1,
  };
  for (const [index, trackName] of symbols.entries()) {
    const result = await resolveTrackSearchContext({
      ...request,
      trackName,
      trackNumber: index + 1,
      trackMbid: "rec" + index,
    });
    assert.equal(result.trackName, tracks[index]?.title);
    assert.equal(result.albumMbid, "symbols");
    assert.equal(result.releaseMbid, "edition");
    assert.equal(result.trackMbid, "rec" + index);
    assert.equal(result.trackNumber, index + 1);
  }
  for (const trackMbid of ["other", "rec1", null]) {
    const result = await resolveTrackSearchContext({
      ...request,
      trackName: "🌈",
      trackNumber: 1,
      trackMbid,
    });
    assert.equal(result.trackName, "🌈");
  }
});
