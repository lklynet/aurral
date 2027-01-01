import "../helpers/unpacedMetadata.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { stubMissingMusicbrainz } from "../helpers/stubFetch.ts";
import { testUser } from "../helpers/userFixtures.ts";
import assert from "node:assert/strict";
import { test, beforeAll, beforeEach, afterAll } from "vite-plus/test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";
import { parseFile } from "music-metadata";

import { writeFlacFixture } from "../helpers/flacFixture.ts";
import {
  cleanupIsolatedState,
  createMockHttpServer,
  resetDatabase,
  setupIsolatedBackend,
} from "../helpers/backendTestHarness.ts";

const [
  isolatedState,
  { db },
  { dbOps },
  libraryStore,
  provider,
  indexService,
  { scanMusicRoot },
  { resolveDownloadRoot },
] = await setupIsolatedBackend(
  "library-match",
  () => import("../../backend/config/db-sqlite.ts"),
  () => import("../../backend/db/helpers/index.ts"),
  () => import("../../backend/services/libraryMediaStore.ts"),
  () => import("../../backend/services/providers/metadataProvider.ts"),
  () => import("../../backend/services/libraryIndexService.ts"),
  () => import("../../backend/services/libraryFileScanner.ts"),
  () => import("../../backend/services/downloadPaths.ts"),
);

const { api } = await import("../../backend/routes/api.ts");
const { getArtistLibraryLookup } = await import("../../backend/routes/library/handlers/misc.ts");

const KNOWN_MBID = "55555555-5555-4555-8555-555555555551";
const OTHER_MBID = "55555555-5555-4555-8555-555555555552";
const MISSING_MBID = "55555555-5555-4555-8555-555555555553";
const MATCHED_BY_NAME_MBID = "55555555-5555-4555-8555-555555555554";
const LINKED_MBID = "55555555-5555-4555-8555-555555555555";
const PICKED_GROUP = "66666666-6666-4666-8666-666666666661";
const OTHER_GROUP = "66666666-6666-4666-8666-666666666662";
const TAGGED_RELEASE = "66666666-6666-4666-8666-666666666670";
const JAPANESE_MBID = "55555555-5555-4555-8555-55555555555a";
const JAPANESE_GROUP = "66666666-6666-4666-8666-66666666666c";
const MISSING_GROUP = "66666666-6666-4666-8666-666666666663";
const ALBUM_ARTIST_MBID = "55555555-5555-4555-8555-555555555557";
const TRACK_GROUP = "66666666-6666-4666-8666-666666666664";
const TRACK_RELEASE = "77777777-7777-4777-8777-777777777771";
const FULL_RECORDING = "88888888-8888-4888-8888-888888888881";
const NEXT_RECORDING = "88888888-8888-4888-8888-888888888882";
const ADDED_MBID = "55555555-5555-4555-8555-555555555558";
const REMATCHED_MBID = "55555555-5555-4555-8555-555555555559";
const ADDED_GROUP = "66666666-6666-4666-8666-666666666665";
const REMATCHED_GROUP = "66666666-6666-4666-8666-666666666666";

const EDITION_GROUP = "66666666-6666-4666-8666-666666666668";
const REPEAT_GROUP = "66666666-6666-4666-8666-666666666669";
const RACE_GROUP = "66666666-6666-4666-8666-66666666666a";
const UNTAGGED_GROUP = "66666666-6666-4666-8666-66666666666b";
const OLD_EDITION = "77777777-7777-4777-8777-777777777772";
const NEW_EDITION = "77777777-7777-4777-8777-777777777773";
const REPEAT_OLD_EDITION = "77777777-7777-4777-8777-777777777774";
const REPEAT_EDITION = "77777777-7777-4777-8777-777777777775";
const RACE_OLD_EDITION = "77777777-7777-4777-8777-777777777776";
const RACE_NEW_EDITION = "77777777-7777-4777-8777-777777777777";
const UNTAGGED_EDITION = "77777777-7777-4777-8777-777777777778";
const KEPT_RECORDING = "88888888-8888-4888-8888-888888888883";
const DROPPED_RECORDING = "88888888-8888-4888-8888-888888888884";
const ADDED_RECORDING = "88888888-8888-4888-8888-888888888885";
const NEW_RELEASE_TRACK = "99999999-9999-4999-8999-999999999991";
const REPEAT_TRACK_1 = "99999999-9999-4999-8999-999999999992";
const REPEAT_TRACK_2 = "99999999-9999-4999-8999-999999999993";

const editionRelease = (id: string, tracks: (string | number)[][], extra: object = {}) => ({
  id,
  status: "Official",
  tracks: tracks.map(([recordingId, title, trackId, mediumNumber, trackPosition], index) => ({
    id: typeof trackId === "string" ? trackId : `${id}-${index + 1}`,
    recordingId: String(recordingId),
    title: String(title),
    artistId: KNOWN_MBID,
    durationMs: 200,
    trackPosition: typeof trackPosition === "number" ? trackPosition : index + 1,
    mediumNumber: typeof mediumNumber === "number" ? mediumNumber : 1,
  })),
  ...extra,
});
let providerAvailable = true;
let server: { url: string; close: () => Promise<void> };
let musicRoot: string;
const artistSearches: (string | null)[] = [];

beforeAll(async () => {
  resetDatabase(db);
  server = await createMockHttpServer((request, response) => {
    if (!providerAvailable) {
      response.writeHead(500);
      response.end();
      return;
    }
    const url = new URL(request.url || "/", "http://mock");
    const artists: Record<string, object> = {
      [KNOWN_MBID]: {
        id: KNOWN_MBID,
        name: "Known Artist",
        albums: [
          { id: PICKED_GROUP, title: "Picked Album", type: "Album", secondaryTypes: [] },
          { id: OTHER_GROUP, title: "Picked Album Live", type: "Album", secondaryTypes: ["Live"] },
        ],
      },
      [OTHER_MBID]: { id: OTHER_MBID, name: "Other Artist" },
      [JAPANESE_MBID]: { id: JAPANESE_MBID, name: "Hikaru Utada", nativeName: "宇多田ヒカル" },
      [REMATCHED_MBID]: { id: REMATCHED_MBID, name: "Rematched Artist" },
    };
    const groups: Record<string, object> = {
      [PICKED_GROUP]: { id: PICKED_GROUP, title: "Picked Album", releases: [] },
      [OTHER_GROUP]: { id: OTHER_GROUP, title: "Picked Album Live", releases: [] },
      [JAPANESE_GROUP]: {
        id: JAPANESE_GROUP,
        title: "First Love",
        nativeTitle: "初恋",
        releases: [],
      },
      [REMATCHED_GROUP]: { id: REMATCHED_GROUP, title: "Rematched Album", releases: [] },
      [TRACK_GROUP]: {
        id: TRACK_GROUP,
        title: "Track Album",
        artistId: KNOWN_MBID,
        artists: [{ id: KNOWN_MBID, name: "Known Artist" }],
        releases: [
          {
            id: TRACK_RELEASE,
            status: "Official",
            tracks: [
              [FULL_RECORDING, "The Whole Title"],
              [NEXT_RECORDING, "Next Song"],
            ].map(([recordingId, title], index) => ({
              id: `${TRACK_RELEASE}-${index + 1}`,
              recordingId,
              title,
              artistId: KNOWN_MBID,
              durationMs: 200,
              trackPosition: index + 1,
              mediumNumber: 1,
            })),
          },
        ],
      },
      [EDITION_GROUP]: {
        id: EDITION_GROUP,
        title: "Edition Album",
        artistId: KNOWN_MBID,
        artists: [{ id: KNOWN_MBID, name: "Known Artist" }],
        releases: [
          editionRelease(OLD_EDITION, [
            [KEPT_RECORDING, "Kept Song"],
            [DROPPED_RECORDING, "Dropped Song"],
          ]),
          editionRelease(
            NEW_EDITION,
            [
              [KEPT_RECORDING, "Kept Song", NEW_RELEASE_TRACK],
              [ADDED_RECORDING, "Added Song"],
            ],
            {
              country: ["JP"],
              releaseDate: "2020-05-01",
              media: [{ format: "CD", position: 1 }],
            },
          ),
        ],
      },
      [REPEAT_GROUP]: {
        id: REPEAT_GROUP,
        title: "Repeat Album",
        artistId: KNOWN_MBID,
        artists: [{ id: KNOWN_MBID, name: "Known Artist" }],
        releases: [
          editionRelease(REPEAT_OLD_EDITION, [[KEPT_RECORDING, "Kept Song"]]),
          editionRelease(
            REPEAT_EDITION,
            [
              [KEPT_RECORDING, "Kept Song", REPEAT_TRACK_1, 1, 1],
              [KEPT_RECORDING, "Kept Song (Bonus)", REPEAT_TRACK_2, 2, 1],
            ],
            {
              country: ["GB"],
              releaseDate: "2021-06-01",
              media: [
                { format: "CD", position: 1 },
                { format: "CD", position: 2 },
              ],
            },
          ),
        ],
      },
      [UNTAGGED_GROUP]: {
        id: UNTAGGED_GROUP,
        title: "Untagged Album",
        artistId: KNOWN_MBID,
        artists: [{ id: KNOWN_MBID, name: "Known Artist" }],
        releases: [
          editionRelease(UNTAGGED_EDITION, [
            [KEPT_RECORDING, "Kept Song"],
            [ADDED_RECORDING, "Added Song"],
            [DROPPED_RECORDING, "Dropped Song"],
          ]),
        ],
      },
      [RACE_GROUP]: {
        id: RACE_GROUP,
        title: "Race Album",
        artistId: KNOWN_MBID,
        artists: [{ id: KNOWN_MBID, name: "Known Artist" }],
        releases: [
          editionRelease(RACE_OLD_EDITION, [
            [KEPT_RECORDING, "Kept Song"],
            [DROPPED_RECORDING, "Dropped Song"],
          ]),
          editionRelease(RACE_NEW_EDITION, [
            [KEPT_RECORDING, "Kept Song", NEW_RELEASE_TRACK],
            [ADDED_RECORDING, "Added Song"],
          ]),
        ],
      },
    };
    let body: object | null = null;
    if (url.pathname.startsWith("/v1/artist/"))
      body = artists[url.pathname.split("/")[3] ?? ""] || null;
    if (url.pathname.startsWith("/v1/album/"))
      body = groups[url.pathname.split("/")[3] ?? ""] || null;
    if (url.pathname === "/v1/search/artist") {
      artistSearches.push(url.searchParams.get("q"));
      body = {
        artists:
          url.searchParams.get("q") === "Wrongly Matched"
            ? [{ id: MATCHED_BY_NAME_MBID, name: "Wrongly Matched" }]
            : [],
      };
    }
    if (!body) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(body));
  });
  const settings = dbOps.getSettings();
  dbOps.updateSettings({
    ...settings,
    integrations: {
      ...settings.integrations,
      metadata: {
        ...settings.integrations.metadata,
        baseUrl: server.url,
      },
    },
  });
  musicRoot = await mkdtemp(path.join(tmpdir(), "aurral-mbid-override-"));
});

beforeEach((t) => {
  stubMissingMusicbrainz(t);
  providerAvailable = true;
  provider.clearMetadataProviderCaches();
});

afterAll(async () => {
  await server?.close();
  if (musicRoot) await rm(musicRoot, { recursive: true, force: true });
  await cleanupIsolatedState(isolatedState);
});

let fixtureCount = 0;

function createArtist(
  name: string,
  {
    mbid = null,
    metadata = null,
  }: Pick<Parameters<typeof libraryStore.upsertLibraryArtist>[0], "mbid" | "metadata"> = {},
) {
  fixtureCount += 1;
  const artist = libraryStore.upsertLibraryArtist({
    identityKey: mbid ? `mbid:${mbid}` : libraryStore.buildFallbackIdentityKey("artist", name),
    mbid,
    name,
    metadata,
  });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: `album-${fixtureCount}`,
    artistId: artist.id,
    title: `${name} Album`,
  });
  const track = libraryStore.upsertLibraryTrack({
    identityKey: `track-${fixtureCount}`,
    title: `${name} Track`,
    artistName: name,
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  libraryStore.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "readonly",
    path: `/library/${fixtureCount}.flac`,
    available: true,
  });
  return { artist, album };
}

const app = signedInAs(testUser(1, { role: "admin" })).route("/", api);

const matchResult = v.looseObject({
  id: v.optional(v.number()),
  merged: v.optional(v.boolean()),
  name: v.optional(v.string()),
  title: v.optional(v.string()),
  musicbrainzName: v.optional(v.nullable(v.string())),
});

const albumMatches = v.object({
  source: v.string(),
  items: v.array(
    v.looseObject({
      id: v.string(),
      secondaryTypes: v.array(v.string()),
      libraryAlbumId: v.nullable(v.number()),
    }),
  ),
});

async function put(url: string, mbid: string | null) {
  const response = await app.request(url, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mbid }),
  });
  const body: unknown = await response.json();
  return { status: response.status, body: v.parse(matchResult, body) };
}

const updateMbid = (artistId: number, mbid: string | null) =>
  put(`/library/artists/${artistId}/mbid`, mbid);

const updateReleaseGroup = (albumId: number, mbid: string | null) =>
  put(`/library/albums/${albumId}/release-group`, mbid);

const albumRow = (id: number) =>
  db
    .prepare<unknown[], import("../../backend/db/rows.ts").LibraryAlbumsRow>(
      "SELECT * FROM library_albums WHERE id = ?",
    )
    .get(id);

const artistRow = (id: number) =>
  db
    .prepare<unknown[], import("../../backend/db/rows.ts").LibraryArtistsRow>(
      "SELECT * FROM library_artists WHERE id = ?",
    )
    .get(id)!;

test("a user can link an unmatched artist to a MusicBrainz ID", async () => {
  const { artist } = createArtist("Unmatched Artist");

  const response = await updateMbid(artist.id, KNOWN_MBID.toUpperCase());

  assert.equal(response.status, 200);
  assert.equal(response.body.musicbrainzName, "Known Artist");
  assert.equal(artistRow(artist.id).mbid, KNOWN_MBID);
  assert.equal(artistRow(artist.id).name, "Unmatched Artist");

  db.prepare(
    "INSERT OR IGNORE INTO users (id, username, password_hash) VALUES (1, 'fan', 'x')",
  ).run();
  const key = artistRow(artist.id).identity_key;
  db.prepare(
    "INSERT INTO subsonic_stars (user_id, entity_kind, entity_key, created_at) VALUES (1, 'artist', ?, 1)",
  ).run(key);
  db.prepare(
    "INSERT INTO subsonic_ratings (user_id, entity_kind, entity_key, rating, updated_at) VALUES (1, 'artist', ?, 4, 1)",
  ).run(key);
  assert.equal((await updateMbid(artist.id, KNOWN_MBID)).status, 200);
  const marks = (table: string) =>
    db.prepare(`SELECT COUNT(*) FROM ${table} WHERE entity_key = ?`).pluck().get(key);
  assert.deepEqual([marks("subsonic_stars"), marks("subsonic_ratings")], [1, 1]);
});

test("matching music under its original name answers with the English one", async () => {
  const { artist, album } = createArtist("宇多田ヒカル");
  db.prepare("UPDATE library_albums SET title = '初恋' WHERE id = ?").run(album.id);
  assert.equal((await updateMbid(artist.id, JAPANESE_MBID)).body.name, "Hikaru Utada");
  assert.equal((await updateReleaseGroup(album.id, JAPANESE_GROUP)).body.title, "First Love");
});

test("linking to an MBID already in the library merges the albums into that artist", async () => {
  const existing = createArtist("Other Artist", { mbid: OTHER_MBID });
  const duplicate = createArtist("Other Artist Variant");
  db.prepare(
    `INSERT INTO library_release_calendar
      (release_group_mbid, artist_id, title, release_date, refreshed_at, created_at, updated_at)
     VALUES ('calendar-release', ?, 'Upcoming', '2099-01-01', 0, 0, 0)`,
  ).run(duplicate.artist.id);

  const response = await updateMbid(duplicate.artist.id, OTHER_MBID);

  assert.equal(response.body.id, existing.artist.id);
  assert.equal(response.body.merged, true);
  assert.equal(artistRow(duplicate.artist.id), undefined);
  assert.equal(
    db
      .prepare<unknown[], { artist_id: number }>(
        "SELECT artist_id FROM library_albums WHERE id = ?",
      )
      .get(duplicate.album.id)!.artist_id,
    existing.artist.id,
  );
  assert.equal(
    db
      .prepare<unknown[], { artist_id: number }>(
        "SELECT artist_id FROM library_release_calendar WHERE release_group_mbid = 'calendar-release'",
      )
      .get()?.artist_id,
    existing.artist.id,
  );
});

test("removing an MBID never merges two artists that share a name", async () => {
  const unmatched = createArtist("Shared Name");
  const tagged = createArtist("Shared Name", { mbid: KNOWN_MBID.replace(/1$/, "9") });

  const response = await updateMbid(tagged.artist.id, null);

  assert.equal(response.status, 200);
  assert.equal(response.body.merged, false);
  assert.equal(artistRow(tagged.artist.id).mbid, null);
  assert.ok(artistRow(unmatched.artist.id));
  assert.equal(
    db
      .prepare<unknown[], { artist_id: number }>(
        "SELECT artist_id FROM library_albums WHERE id = ?",
      )
      .get(tagged.album.id)!.artist_id,
    tagged.artist.id,
  );
});

test("clearing a wrong automatic match keeps the artist unmatched on later scans", async () => {
  const { artist } = createArtist("Wrongly Matched");
  const matching = await indexService.scanConfiguredLibrary({
    musicRoot,
    includeReadOnly: false,
  });
  assert.equal(artistRow(artist.id).mbid, MATCHED_BY_NAME_MBID);
  assert.equal(matching.metadataResolved, true);

  const response = await updateMbid(artist.id, null);
  const later = await indexService.scanConfiguredLibrary({
    musicRoot,
    includeReadOnly: false,
  });

  assert.equal(later.metadataResolved, false);
  assert.equal(response.status, 200);
  assert.equal(artistRow(artist.id).mbid, null);
});

test("an artist with no match is searched again only when its albums change or on a full scan", async () => {
  const name = "Nobody Knows This Artist";
  const { artist } = createArtist(name);
  const searchesDuringScan = async (options: { force?: boolean } = {}) => {
    // The hourly cache cleanup can drop a search answer long before it expires.
    db.prepare("DELETE FROM metadata_response_cache").run();
    provider.clearMetadataProviderCaches();
    artistSearches.length = 0;
    await indexService.scanConfiguredLibrary({ musicRoot, includeReadOnly: false, ...options });
    return artistSearches.filter((query) => query === name).length;
  };

  assert.equal(await searchesDuringScan(), 1);
  assert.equal(await searchesDuringScan(), 0);
  assert.equal(await searchesDuringScan({ force: true }), 1);

  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "album-added-later",
    artistId: artist.id,
    title: "Added Later",
  });
  const track = libraryStore.upsertLibraryTrack({
    identityKey: "track-added-later",
    title: "Added Later",
    artistName: name,
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  libraryStore.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: "readonly",
    path: "/library/added-later.flac",
    available: true,
  });

  assert.equal(await searchesDuringScan(), 1);
  assert.equal(await searchesDuringScan(), 0);
});

test("MBID edits are rejected without changing the artist when they cannot be verified", async () => {
  const { artist } = createArtist("Unverified Artist");

  const missing = await updateMbid(artist.id, MISSING_MBID);
  const invalid = await updateMbid(artist.id, "not-an-mbid");
  providerAvailable = false;
  provider.clearMetadataProviderCaches();
  const offline = await updateMbid(artist.id, OTHER_MBID);

  assert.deepEqual([missing.status, invalid.status, offline.status], [404, 400, 503]);
  assert.equal(artistRow(artist.id).mbid, null);
});

test("the Discover lookup points to the library artist", () => {
  const indexed = createArtist("Indexed Only Artist", { mbid: LINKED_MBID });
  const missingTrack = libraryStore.upsertLibraryTrack({
    identityKey: "track-missing-file",
    title: "Missing Track",
    artistName: "Indexed Only Artist",
  });
  libraryStore.linkLibraryAlbumTrack({
    albumId: indexed.album.id,
    trackId: missingTrack.id,
    trackNumber: 2,
  });

  const indexedLookup = getArtistLibraryLookup(LINKED_MBID);
  const missingLookup = getArtistLibraryLookup(MISSING_MBID);

  assert.equal(indexedLookup.exists, true);
  assert.equal(indexedLookup.libraryArtistId, String(indexed.artist.id));
  assert.deepEqual(
    indexedLookup.ownedTracks.map(({ title, album, streamPath, libraryAlbumId }) => ({
      title,
      album,
      streamPath,
      libraryAlbumId,
    })),
    [
      {
        title: "Indexed Only Artist Track",
        album: "Indexed Only Artist Album",
        streamPath: `/library/stream/${indexed.album.id}/${indexedLookup.ownedTracks[0]?.libraryTrackId}`,
        libraryAlbumId: indexed.album.id,
      },
    ],
  );
  assert.equal(missingLookup.libraryArtistId, null);
  assert.deepEqual(missingLookup.ownedTracks, []);
});

test("a hand-picked release group keeps an untagged album's files through full rescans, after merging into an album with another title", async () => {
  const root = path.join(musicRoot, "hand-picked");
  const filePath = await writeFlacFixture(
    path.join(root, "Hand Artist", "Folder Title", "01 Song.flac"),
    { artist: "Hand Artist", album: "Folder Title", title: "Song", track: "1" },
  );
  await scanMusicRoot({ rootPath: root, source: "readonly" });
  const fileAlbum = () =>
    db
      .prepare<[string], number>("SELECT album_id FROM library_media_files WHERE path = ?")
      .pluck()
      .get(filePath);
  const folderAlbum = fileAlbum()!;
  const target = libraryStore.upsertLibraryAlbum({
    identityKey: `release-group:${PICKED_GROUP}`,
    releaseGroupMbid: PICKED_GROUP,
    artistId: albumRow(folderAlbum)!.artist_id,
    title: "Picked Album",
  });

  const response = await updateReleaseGroup(folderAlbum, PICKED_GROUP);
  await scanMusicRoot({ rootPath: root, source: "readonly", force: true });

  assert.equal(response.status, 200);
  assert.deepEqual([response.body.id, response.body.merged], [target.id, true]);
  assert.equal(fileAlbum(), target.id);
  assert.equal(albumRow(target.id)?.title, "Picked Album");
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM library_albums WHERE title = 'Folder Title'").pluck().get(),
    0,
  );
});

test("rematching an artist and album Aurral added leaves their old MBIDs behind", async () => {
  const { artist, album } = createArtist("Added Artist", {
    mbid: ADDED_MBID,
    metadata: { id: ADDED_MBID, foreignArtistId: ADDED_MBID, librarySource: "aurral" },
  });
  db.prepare(
    "UPDATE library_albums SET identity_key = ?, mbid = ?, release_group_mbid = ?, metadata_json = ? WHERE id = ?",
  ).run(
    `release-group:${ADDED_GROUP}`,
    ADDED_GROUP,
    ADDED_GROUP,
    JSON.stringify({
      id: ADDED_GROUP,
      foreignAlbumId: ADDED_GROUP,
      librarySource: "aurral",
      trackListComplete: true,
      requestedRelease: TRACK_RELEASE,
      edition: "expanded",
    }),
    album.id,
  );
  const missing = libraryStore.upsertLibraryTrack({
    identityKey: `recording:${NEXT_RECORDING}`,
    mbid: NEXT_RECORDING,
    title: "Only On The Old Group",
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: missing.id, trackNumber: 2 });

  assert.equal((await updateMbid(artist.id, REMATCHED_MBID)).status, 200);
  assert.equal((await updateReleaseGroup(album.id, REMATCHED_GROUP)).status, 200);

  const rematched = v.parse(
    v.record(v.string(), v.unknown()),
    JSON.parse(albumRow(album.id)!.metadata_json!),
  );
  assert.deepEqual(
    ["trackListComplete", "requestedRelease", "edition"].filter((key) => key in rematched),
    [],
  );
  assert.equal(
    db
      .prepare("SELECT track_id FROM library_album_tracks WHERE album_id = ?")
      .pluck()
      .all(album.id)
      .includes(missing.id),
    false,
  );
  assert.equal(
    libraryStore.getLibraryAlbumsToList().some((entry) => entry.id === album.id),
    true,
  );

  const albumsFor = async (reference: string) => {
    const response = await app.request(`/library/albums?artistId=${reference}`);
    return v.parse(
      v.array(
        v.looseObject({
          id: v.string(),
          mbid: v.nullable(v.string()),
          releaseGroupMbid: v.nullable(v.string()),
        }),
      ),
      await response.json(),
    );
  };
  const albumLookup = await app.request("/library/albums/lookup/batch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mbids: [ADDED_GROUP, REMATCHED_GROUP] }),
  });

  assert.deepEqual(await albumsFor(ADDED_MBID), []);
  assert.deepEqual(
    (await albumsFor(REMATCHED_MBID)).map((entry) => [
      entry.id,
      entry.mbid,
      entry.releaseGroupMbid,
    ]),
    [[String(album.id), null, REMATCHED_GROUP]],
  );
  assert.deepEqual(
    Object.keys(v.parse(v.record(v.string(), v.unknown()), await albumLookup.json())),
    [REMATCHED_GROUP],
  );
  assert.equal(getArtistLibraryLookup(ADDED_MBID).exists, false);
});

test("an album whose match was removed by hand stays out of automatic matching", async () => {
  const { album } = createArtist("Unmatched Album Artist", { mbid: ALBUM_ARTIST_MBID });
  const untagged = () =>
    libraryStore.getUntaggedLibraryAlbums({ retry: true }).map((entry) => entry.id);
  assert.ok(untagged().includes(album.id));

  const picked = await updateReleaseGroup(album.id, OTHER_GROUP);
  const removed = await updateReleaseGroup(album.id, null);

  assert.deepEqual([picked.status, removed.status], [200, 200]);
  assert.equal(albumRow(album.id)?.release_group_mbid, null);
  assert.ok(!untagged().includes(album.id));
});

test("album matches are rejected without changing the album when they cannot be applied, including while any of its files is tagged", async () => {
  const { album } = createArtist("Refused Album Artist");
  const root = path.join(musicRoot, "partly-tagged");
  const folder = path.join(root, "Tagged Album Artist", "Mixed Album");
  const files = [
    await writeFlacFixture(path.join(folder, "01 Tagged.flac"), {
      artist: "Tagged Album Artist",
      album: "Mixed Album",
      title: "Tagged",
      track: "1",
      MUSICBRAINZ_ALBUMID: TAGGED_RELEASE,
    }),
    await writeFlacFixture(path.join(folder, "02 Untagged.flac"), {
      artist: "Tagged Album Artist",
      album: "Mixed Album",
      title: "Untagged",
      track: "2",
    }),
  ];
  await scanMusicRoot({ rootPath: root, source: "readonly" });
  await scanMusicRoot({ rootPath: root, source: "readonly", changedPaths: [files[1]!] });
  const [tagged, ...rest] = files.map((filePath) =>
    db
      .prepare<[string], number>("SELECT album_id FROM library_media_files WHERE path = ?")
      .pluck()
      .get(filePath),
  );
  assert.deepEqual(rest, [tagged]);

  const statuses = [
    (await updateReleaseGroup(album.id, MISSING_GROUP)).status,
    (await updateReleaseGroup(album.id, "not-an-mbid")).status,
    (await updateReleaseGroup(tagged!, OTHER_GROUP)).status,
  ];

  assert.deepEqual(statuses, [404, 400, 409]);
  assert.deepEqual(
    [album.id, tagged!].map((id) => albumRow(id)?.release_group_mbid),
    [null, null],
  );
});

test("an album's matches are its artist's releases, marking the one the Library already has", async () => {
  const { artist, album } = createArtist("Discography Artist", { mbid: KNOWN_MBID });
  const owned = libraryStore.upsertLibraryAlbum({
    identityKey: `release-group:${OTHER_GROUP}`,
    releaseGroupMbid: OTHER_GROUP,
    artistId: artist.id,
    title: "Picked Album Live",
  });

  const response = await app.request(`/library/albums/${album.id}/matches`);
  const json: unknown = await response.json();
  const body = v.parse(albumMatches, json);

  assert.equal(body.source, "discography");
  assert.deepEqual(
    body.items.map((item) => [item.id, item.secondaryTypes]),
    [
      [PICKED_GROUP, []],
      [OTHER_GROUP, ["Live"]],
    ],
  );
  assert.equal(body.items[1]?.libraryAlbumId, owned.id);
});

const trackMatch = v.object({
  id: v.optional(v.number()),
  title: v.optional(v.string()),
  error: v.optional(v.string()),
});

const matchTrack = async (trackId: number, mbid: string) => {
  const response = await app.request(`/library/tracks/${trackId}/recording`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mbid }),
  });
  const body: unknown = await response.json();
  return { status: response.status, body: v.parse(trackMatch, body) };
};

async function scanPartialTrack() {
  const root = resolveDownloadRoot();
  const filePath = await writeFlacFixture(
    path.join(root, "Known Artist", "Track Album", "03 The Whole.flac"),
    {
      artist: "Known Artist",
      album: "Track Album",
      title: "The Whole",
      track: "3",
      MUSICBRAINZ_RELEASEGROUPID: TRACK_GROUP,
    },
  );
  await scanMusicRoot({ rootPath: root, source: "aurral" });
  const track = db
    .prepare<[string], import("../../backend/db/rows.ts").LibraryTracksRow>(
      `SELECT track.* FROM library_tracks AS track
       JOIN library_media_files AS file ON file.track_id = track.id
       WHERE file.path = ?`,
    )
    .get(filePath)!;
  return { filePath, track };
}

test("matching a track retags its file with the recording's title and keeps its favorites", async () => {
  const { filePath, track } = await scanPartialTrack();
  const albumId = Number(
    db.prepare("SELECT album_id FROM library_media_files WHERE path = ?").pluck().get(filePath),
  );
  const missing = libraryStore.upsertLibraryTrack({
    identityKey: `recording:${FULL_RECORDING}`,
    mbid: FULL_RECORDING,
    title: "The Whole Title",
  });
  libraryStore.linkLibraryAlbumTrack({ albumId, trackId: missing.id, trackNumber: 1 });
  db.prepare(
    "INSERT OR IGNORE INTO users (id, username, password_hash) VALUES (1, 'fan', 'x')",
  ).run();
  db.prepare(
    "INSERT INTO subsonic_stars (user_id, entity_kind, entity_key, created_at) VALUES (1, 'song', ?, 1)",
  ).run(track.identity_key);

  const listed: unknown = await (await app.request(`/library/tracks/${track.id}/matches`)).json();
  const response = await matchTrack(track.id, FULL_RECORDING);

  assert.deepEqual(
    v
      .parse(v.object({ items: v.array(v.looseObject({ id: v.string() })) }), listed)
      .items.map((item) => item.id),
    [FULL_RECORDING, NEXT_RECORDING],
  );
  assert.equal(response.status, 200);
  const { common } = await parseFile(filePath);
  assert.deepEqual(
    [common.title, common.album, common.mbRecordingId, common.mbReleaseId],
    ["The Whole Title", "Track Album", FULL_RECORDING, TRACK_RELEASE],
  );
  const matched = db
    .prepare<[number], import("../../backend/db/rows.ts").LibraryTracksRow>(
      "SELECT * FROM library_tracks WHERE id = ?",
    )
    .get(response.body.id!);
  assert.deepEqual([matched?.title, matched?.mbid], ["The Whole Title", FULL_RECORDING]);
  assert.deepEqual(
    db
      .prepare("SELECT track_number FROM library_album_tracks WHERE album_id = ? AND track_id = ?")
      .pluck()
      .all(albumId, matched?.id),
    [1],
  );
  assert.equal(
    db
      .prepare("SELECT entity_key FROM subsonic_stars WHERE user_id = 1 AND entity_kind = 'song'")
      .pluck()
      .get(),
    matched?.identity_key,
  );
});

test("a track match that cannot be applied leaves the file as it was", async () => {
  await writeFlacFixture(
    path.join(resolveDownloadRoot(), "Known Artist", "Track Album", "02 Next Song.flac"),
    {
      artist: "Known Artist",
      album: "Track Album",
      title: "Next Song",
      track: "2",
      MUSICBRAINZ_RELEASEGROUPID: TRACK_GROUP,
      MUSICBRAINZ_TRACKID: NEXT_RECORDING,
    },
  );
  const { filePath, track } = await scanPartialTrack();
  const before = await readFile(filePath);
  const { album } = createArtist("Read Only Track Artist");
  const readOnlyTrack = db
    .prepare("SELECT track_id FROM library_album_tracks WHERE album_id = ?")
    .pluck()
    .get(album.id);

  const statuses = [
    (await matchTrack(track.id, MISSING_MBID)).status,
    (await matchTrack(track.id, NEXT_RECORDING)).status,
    (await matchTrack(track.id, "not-an-mbid")).status,
    (await matchTrack(Number(readOnlyTrack), FULL_RECORDING)).status,
  ];

  assert.deepEqual(statuses, [404, 409, 400, 409]);
  assert.deepEqual(await readFile(filePath), before);
});

test("choosing another edition retags only Aurral's files of songs on it", async () => {
  const root = resolveDownloadRoot();
  const oldTags = (recordingId: string, title: string, track: string) => ({
    artist: "Known Artist",
    album: "Edition Album",
    title,
    track,
    MUSICBRAINZ_RELEASEGROUPID: EDITION_GROUP,
    MUSICBRAINZ_ALBUMID: OLD_EDITION,
    MUSICBRAINZ_TRACKID: recordingId,
    RELEASECOUNTRY: "US",
    LABEL: "Old Label",
    BARCODE: "0123456789012",
    CATALOGNUMBER: "OLD-1",
    DISCSUBTITLE: "Old Bonus Disc",
  });
  const folder = path.join(root, "Known Artist", "Edition Album");
  const kept = await writeFlacFixture(
    path.join(folder, "01 Kept Song.flac"),
    oldTags(KEPT_RECORDING, "Kept Song", "1"),
  );
  const dropped = await writeFlacFixture(
    path.join(folder, "02 Dropped Song.flac"),
    oldTags(DROPPED_RECORDING, "Dropped Song", "2"),
  );
  const scan = () =>
    indexService.scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });
  await scan();
  const file = db.prepare<[string], { album_id: number; track_id: number }>(
    "SELECT album_id, track_id FROM library_media_files WHERE path = ?",
  );
  const { album_id: albumId, track_id: trackId } = file.get(kept)!;
  const readOnly = await writeFlacFixture(
    path.join(musicRoot, "01 Kept Song.flac"),
    oldTags(KEPT_RECORDING, "Kept Song", "1"),
  );
  libraryStore.upsertLibraryMediaFile({
    trackId,
    albumId,
    source: "readonly",
    path: readOnly,
    available: true,
  });
  const before = await Promise.all([dropped, readOnly].map((entry) => readFile(entry)));
  const identityKey = db
    .prepare("SELECT identity_key FROM library_tracks WHERE id = ?")
    .pluck()
    .get(trackId);
  db.prepare(
    "INSERT OR IGNORE INTO users (id, username, password_hash) VALUES (1, 'fan', 'x')",
  ).run();
  db.prepare(
    "INSERT INTO subsonic_stars (user_id, entity_kind, entity_key, created_at) VALUES (1, 'song', ?, 1)",
  ).run(identityKey);

  const response = await app.request(`/library/albums/${albumId}/edition`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ releaseMbid: NEW_EDITION }),
  });

  const body: unknown = await response.json();
  assert.deepEqual(body, {
    success: true,
    releaseMbid: NEW_EDITION,
    retag: { updated: 1, unchanged: ["Dropped Song", "Kept Song"], failed: [] },
  });
  const { common } = await parseFile(kept);
  assert.deepEqual(
    [
      common.mbReleaseId,
      common.mbReleaseTrackId,
      common.trackTotal,
      common.releaseCountry,
      common.media,
      common.date,
      common.labels,
      common.barcode,
      common.catalogNumber,
      common.discSubtitle,
    ],
    [
      NEW_EDITION,
      NEW_RELEASE_TRACK,
      2,
      "JP",
      "CD",
      "2020-05-01",
      undefined,
      undefined,
      undefined,
      undefined,
    ],
  );
  assert.deepEqual(await Promise.all([dropped, readOnly].map((entry) => readFile(entry))), before);
  const state = () => [
    file.get(kept),
    db
      .prepare(
        "SELECT entity_key FROM subsonic_stars WHERE entity_kind = 'song' AND entity_key = ?",
      )
      .pluck()
      .get(identityKey),
    db
      .prepare(
        "SELECT json_extract(metadata_json, '$.requestedRelease') FROM library_albums WHERE id = ?",
      )
      .pluck()
      .get(albumId),
    db
      .prepare(
        `SELECT track.title FROM library_album_tracks AS link
         JOIN library_tracks AS track ON track.id = link.track_id
         WHERE link.album_id = ? ORDER BY track.title`,
      )
      .pluck()
      .all(albumId),
  ];
  const expected = [
    { album_id: albumId, track_id: trackId },
    identityKey,
    NEW_EDITION,
    ["Added Song", "Dropped Song", "Kept Song"],
  ];
  assert.deepEqual(state(), expected);
  await scan();
  assert.deepEqual(state(), expected);
});

test("choosing an edition that lists a recording twice retags each file once at its own position", async () => {
  const root = resolveDownloadRoot();
  const folder = path.join(root, "Known Artist", "Repeat Album");
  const disc1 = await writeFlacFixture(path.join(folder, "01 Kept Song.flac"), {
    artist: "Known Artist",
    album: "Repeat Album",
    title: "Kept Song",
    track: "1",
    disc: "1",
    MUSICBRAINZ_RELEASEGROUPID: REPEAT_GROUP,
    MUSICBRAINZ_ALBUMID: REPEAT_OLD_EDITION,
    MUSICBRAINZ_TRACKID: KEPT_RECORDING,
  });
  await indexService.scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });
  const { album_id: albumId } = db
    .prepare<[string], { album_id: number }>(
      "SELECT album_id FROM library_media_files WHERE path = ?",
    )
    .get(disc1)!;

  const response = await app.request(`/library/albums/${albumId}/edition`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ releaseMbid: REPEAT_EDITION }),
  });

  assert.deepEqual(await response.json(), {
    success: true,
    releaseMbid: REPEAT_EDITION,
    retag: { updated: 1, unchanged: [], failed: [] },
  });
  const { common } = await parseFile(disc1);
  assert.deepEqual(
    [
      common.mbReleaseId,
      common.mbReleaseTrackId,
      common.title,
      common.discNumber,
      common.trackNumber,
    ],
    [REPEAT_EDITION, REPEAT_TRACK_1, "Kept Song", 1, 1],
  );
});

test("concurrent edition switches serialize so files match the saved edition", async () => {
  const root = resolveDownloadRoot();
  const folder = path.join(root, "Known Artist", "Race Album");
  const kept = await writeFlacFixture(path.join(folder, "01 Kept Song.flac"), {
    artist: "Known Artist",
    album: "Race Album",
    title: "Kept Song",
    track: "1",
    MUSICBRAINZ_RELEASEGROUPID: RACE_GROUP,
    MUSICBRAINZ_ALBUMID: RACE_OLD_EDITION,
    MUSICBRAINZ_TRACKID: KEPT_RECORDING,
  });
  const dropped = await writeFlacFixture(path.join(folder, "02 Dropped Song.flac"), {
    artist: "Known Artist",
    album: "Race Album",
    title: "Dropped Song",
    track: "2",
    MUSICBRAINZ_RELEASEGROUPID: RACE_GROUP,
    MUSICBRAINZ_ALBUMID: RACE_OLD_EDITION,
    MUSICBRAINZ_TRACKID: DROPPED_RECORDING,
  });
  await indexService.scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });
  const { album_id: albumId } = db
    .prepare<[string], { album_id: number }>(
      "SELECT album_id FROM library_media_files WHERE path = ?",
    )
    .get(kept)!;

  const switchTo = (releaseMbid: string) =>
    app.request(`/library/albums/${albumId}/edition`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ releaseMbid }),
    });

  const [first, second] = await Promise.all([
    switchTo(RACE_OLD_EDITION),
    switchTo(RACE_NEW_EDITION),
  ]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);

  const savedRelease = db
    .prepare(
      "SELECT json_extract(metadata_json, '$.requestedRelease') FROM library_albums WHERE id = ?",
    )
    .pluck()
    .get(albumId);
  assert.equal(savedRelease, RACE_NEW_EDITION);
  const keptTags = (await parseFile(kept)).common;
  assert.equal(keptTags.mbReleaseId, RACE_NEW_EDITION);
  const droppedTags = (await parseFile(dropped)).common;
  assert.equal(droppedTags.mbReleaseId, RACE_OLD_EDITION);
});

test("refreshing tags after Match album writes the album's tags the first time", async () => {
  const root = resolveDownloadRoot();
  const folder = path.join(root, "Known Artist", "Source Name");
  const tags = (title: string, track: string) => ({
    artist: "Known Artist",
    album: "Source Name",
    title,
    track,
  });
  const kept = await writeFlacFixture(path.join(folder, "01.flac"), tags("Kept Song", "1"));
  const added = await writeFlacFixture(
    path.join(folder, "02.flac"),
    tags('Added Song - From "Film"/Soundtrack Version', "2"),
  );
  const other = await writeFlacFixture(path.join(folder, "03.flac"), tags("Another Song", "3"));
  const before = await readFile(other);
  await indexService.scanConfiguredLibrary({ musicRoot: root, includeReadOnly: false });
  const albumId = db
    .prepare<[string], number>("SELECT album_id FROM library_media_files WHERE path = ?")
    .pluck();
  await updateReleaseGroup(albumId.get(kept)!, UNTAGGED_GROUP);

  const response = await app.request(`/library/albums/${albumId.get(kept)}/refresh-tags`, {
    method: "POST",
  });

  assert.deepEqual(await response.json(), {
    success: true,
    releaseMbid: UNTAGGED_EDITION,
    retag: { updated: 2, unchanged: ["Another Song"], failed: [] },
  });
  const written = await Promise.all(
    [kept, added].map(async (file) => (await parseFile(file)).common),
  );
  assert.deepEqual(
    written.map(({ title, mbRecordingId, mbReleaseId }) => [title, mbRecordingId, mbReleaseId]),
    [
      ["Kept Song", KEPT_RECORDING, UNTAGGED_EDITION],
      ["Added Song", ADDED_RECORDING, UNTAGGED_EDITION],
    ],
  );
  assert.deepEqual(await readFile(other), before);
});
