import "../helpers/unpacedMetadata.ts";
import { asAppError } from "../../lib/errors.ts";
import { test, vi } from "vite-plus/test";
import assert from "node:assert/strict";

import { createMockHttpServer, resetDatabase } from "../helpers/backendTestHarness.ts";
import { testUser } from "../helpers/userFixtures.ts";
import { db } from "../../backend/config/db-sqlite.ts";
import { dbOps } from "../../backend/db/helpers/index.ts";
import * as libraryStore from "../../backend/services/libraryMediaStore.ts";
import { clearMetadataProviderCaches } from "../../backend/services/providers/metadataProvider.ts";
import { searchUnified } from "../../backend/services/unifiedSearchService.ts";
import {
  normalizeAlbumReleaseTypesFilter,
  searchAlbums,
  searchArtists,
  searchLabels,
} from "../../backend/services/searchService.ts";
import labelsRoute from "../../backend/routes/labels.ts";
import { libraryManager } from "../../backend/services/libraryManager.ts";

async function withMetadataServer(
  handler: Parameters<typeof createMockHttpServer>[0],
  run: () => Promise<void>,
) {
  const server = await createMockHttpServer(handler);
  const originalSettings = dbOps.getSettings();
  dbOps.updateSettings({
    ...originalSettings,
    integrations: {
      ...originalSettings.integrations,
      metadata: { ...originalSettings.integrations.metadata, baseUrl: server.url },
    },
  });
  clearMetadataProviderCaches();
  try {
    await run();
  } finally {
    clearMetadataProviderCaches();
    dbOps.updateSettings(originalSettings);
    await server.close();
  }
}

test("searchArtists normalizes v1 metadata artists", async () => {
  let requests = 0;
  await withMetadataServer(
    (request, response) => {
      if (!request.url?.startsWith("/v1/search/artist")) {
        response.writeHead(404);
        response.end();
        return;
      }
      requests += 1;
      if (requests === 1) {
        response.writeHead(503);
        response.end();
        return;
      }
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          artists: [
            {
              id: "artist-mbid",
              name: "Adele",
              sortName: "Adele",
              type: "Person",
              genres: ["pop"],
              image: "https://images.example/adele.jpg",
            },
          ],
        }),
      );
    },
    async () => {
      const result = await searchArtists("Adele", 5, 0);
      assert.equal(result.items[0]?.id, "artist-mbid");
      assert.equal(result.items[0]?.name, "Adele");
      assert.equal(result.items[0]?.artistType, "Person");
      assert.deepEqual(result.items[0]?.genres, ["Pop"]);
      assert.equal(result.items[0]?.imageUrl, "https://images.example/adele.jpg");
      assert.equal(requests, 2);
    },
  );
});

test("searchAlbums maps the album's artist name and MBID", async () => {
  await withMetadataServer(
    (request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          albums: request.url?.startsWith("/v1/search/album")
            ? [
                {
                  id: "agaetis",
                  title: "Ágætis byrjun",
                  artistId: "sigur-ros",
                  artistName: "Sigur Rós",
                },
              ]
            : [],
        }),
      );
    },
    async () => {
      const [album] = (await searchAlbums("Agaetis byrjun", 5, 0)).items;
      assert.ok(album);
      assert.deepEqual([album.artistName, album.artistMbid], ["Sigur Rós", "sigur-ros"]);
    },
  );
});

test("searchAlbums puts the album an artist and title search names first", async () => {
  const album = (id: string, artistName: string, title: string, secondaryTypes: string[] = []) => ({
    id,
    title,
    secondaryTypes,
    artistId: artistName,
    artistName,
  });
  await withMetadataServer(
    (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          albums:
            url.pathname !== "/v1/search/album"
              ? []
              : [
                  album(
                    "tribute",
                    "Royal Philharmonic Orchestra",
                    "Plays Fleetwood Mac's Rumours",
                    ["Compilation"],
                  ),
                  album("bundle", "Fleetwood Mac", "Fleetwood Mac / Rumours", ["Compilation"]),
                  album("self-titled", "Fleetwood Mac", "Fleetwood Mac"),
                  album("cello", "Trevor Exter", "Fleetwood Mac Rumours: Solo Cello"),
                  album("rumours", "Fleetwood Mac", "Rumours"),
                ].slice(0, Number(url.searchParams.get("limit")) || undefined),
        }),
      );
    },
    async () => {
      const [first] = (await searchAlbums("Fleetwood Mac Rumours", 2, 0)).items;
      assert.ok(first);
      assert.deepEqual([first.artistName, first.title], ["Fleetwood Mac", "Rumours"]);
    },
  );
});

test("searchAlbums reports a further page while more results exist", async () => {
  await withMetadataServer(
    (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          albums:
            url.pathname !== "/v1/search/album"
              ? []
              : Array.from({ length: 45 }, (_, index) => ({
                  id: `album-${index}`,
                  title: `Paged Album ${index}`,
                  artistId: "paged",
                  artistName: "Paged Artist",
                })).slice(0, Number(url.searchParams.get("limit")) || undefined),
        }),
      );
    },
    async () => {
      assert.equal((await searchAlbums("Paged Album", 20, 20)).hasMore, true);
    },
  );
});

test("normalizeAlbumReleaseTypesFilter removes invalid and duplicate release types", () => {
  assert.deepEqual(normalizeAlbumReleaseTypesFilter("Album,Live,Album,Invalid"), ["Album", "Live"]);
});

test("requestAlbumFromSearch preserves an addAlbum conflict status", async () => {
  vi.spyOn(libraryManager, "getArtist").mockReturnValue({
    id: "7",
    artistName: "Boards of Canada",
    mbid: "artist-mbid",
  } as ReturnType<typeof libraryManager.getArtist>);
  vi.spyOn(libraryManager, "addAlbum").mockImplementation(async () => ({
    error: "Album belongs to a different artist",
    statusCode: 409,
  }));

  await assert.rejects(
    () =>
      libraryManager.requestAlbumFromSearch({
        albumMbid: "album-mbid",
        albumName: "Geogaddi",
        artistMbid: "artist-mbid",
        artistName: "Boards of Canada",
      }),
    (error) => {
      assert.equal(asAppError(error)?.statusCode, 409);
      assert.equal(asAppError(error)?.message ?? "", "Album belongs to a different artist");
      return true;
    },
  );
});

test("requestAlbumFromSearch rejects when artist must be created without addArtist permission", async () => {
  vi.spyOn(libraryManager, "getArtist").mockReturnValue(null);

  await assert.rejects(
    () =>
      libraryManager.requestAlbumFromSearch({
        albumMbid: "album-mbid",
        albumName: "Chrono Trigger",
        artistMbid: "artist-mbid",
        artistName: "Various Artists",
        user: testUser(1, { permissions: { addAlbum: true, addArtist: false } }),
      }),
    (error) => {
      assert.equal(asAppError(error)?.statusCode, 403);
      assert.match(asAppError(error)?.message ?? "", /Permission required: addArtist/);
      return true;
    },
  );
});

test("searchLabels and /labels/:mbid normalize AurralBrainz label responses", async () => {
  const labelMbid = "46f0f4cd-8aab-4b33-b698-f459faf64190";
  const albumMbid = "11111111-1111-4111-8111-111111111111";
  const vaAlbumMbid = "22222222-2222-4222-8222-222222222222";
  await withMetadataServer(
    (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      response.setHeader("content-type", "application/json");
      if (url.pathname === "/v1/search" || url.pathname === "/v1/search/label") {
        response.end(
          JSON.stringify({
            ...(url.pathname === "/v1/search" && { artists: [], albums: [], tracks: [] }),
            labels: [
              {
                id: labelMbid,
                name: "Warp Records",
                type: "Original Production",
                country: "GB",
                disambiguation: "UK electronic label",
                aliases: ["Warp"],
                releaseCount: 412,
                listeners: 900000,
              },
            ],
          }),
        );
        return;
      }
      if (url.pathname === `/v1/label/${labelMbid}`) {
        response.end(
          JSON.stringify({
            id: labelMbid,
            name: "Warp Records",
            type: "Original Production",
            country: "GB",
            disambiguation: "UK electronic label",
            aliases: ["Warp"],
            links: [],
            releaseCount: 2,
            filteredCount: 2,
            offset: Number(url.searchParams.get("offset") ?? "0"),
            limit: Number(url.searchParams.get("limit") ?? "100"),
            releases: [
              {
                id: albumMbid,
                title: "Geogaddi",
                artistId: "69158f97-4c07-4c4e-baf8-4e4ab1ed666e",
                artistName: "Boards of Canada",
                type: "Album",
                secondaryTypes: [],
                releaseDate: "2002-02-18",
                cover: null,
                catalogNumber: "WARPCD101",
                listeners: 500000,
              },
              {
                id: vaAlbumMbid,
                title: "Warp20",
                artistId: "89ad4ac3-39f7-470e-963a-56509c546377",
                artistName: "Various Artists",
                type: "Album",
                secondaryTypes: ["Compilation"],
                releaseDate: "2009-09-28",
                cover: null,
                catalogNumber: "WARP20",
                listeners: 10000,
              },
            ],
          }),
        );
        return;
      }
      response.writeHead(404);
      response.end();
    },
    async () => {
      const found = await searchLabels("Warp", 10, 0);
      assert.equal(found.scope, "label");
      assert.equal(found.items.length, 1);
      assert.equal(found.items[0]?.id, labelMbid);
      assert.equal(found.items[0]?.country, "GB");
      assert.equal(found.items[0]?.releaseCount, 412);

      const unified = await searchUnified("Warp", { limit: 10 });
      assert.equal(unified.labels.length, 1);
      assert.equal(unified.labels[0]?.id, labelMbid);
      assert.equal(unified.labels[0]?.name, "Warp Records");
      assert.equal(unified.labels[0]?.country, "GB");

      const res = await labelsRoute.request(`/labels/${labelMbid}?type=Album&limit=50&offset=0`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        id: string;
        name: string;
        releases: { id: string; catalogNumber: string | null; isVariousArtists: boolean }[];
      };
      assert.equal(body.id, labelMbid);
      assert.equal(body.releases.length, 2);
      assert.equal(body.releases[0]?.catalogNumber, "WARPCD101");
      assert.equal(body.releases[0]?.isVariousArtists, false);
      assert.equal(body.releases[1]?.isVariousArtists, true);

      const badRes = await labelsRoute.request("/labels/not-a-uuid");
      assert.equal(badRes.status, 400);
    },
  );
});

test("searchAlbums merges MusicBrainz release groups when includeMusicbrainz is set (#2580)", async () => {
  const scoreMbid = "11111111-1111-4111-8111-111111111111";
  const soundtrackMbid = "581b136d-5e67-3113-9643-7ead267a9ad6";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const rawUrl = input instanceof Request ? input.url : String(input);
    const parsed = new URL(rawUrl);
    if (parsed.hostname === "musicbrainz.org" && parsed.pathname === "/ws/2/release-group") {
      return Response.json({
        "release-groups": [
          {
            id: scoreMbid,
            score: 100,
            title: "Need for Speed: ProStreet (Original Video Game Score)",
            "primary-type": "Album",
            "secondary-types": ["Soundtrack"],
            "artist-credit": [{ name: "Junkie XL", artist: { id: "jxl", name: "Junkie XL" } }],
          },
          {
            id: soundtrackMbid,
            score: 100,
            title: "Need for Speed: ProStreet",
            "primary-type": "Album",
            "secondary-types": ["Soundtrack", "Compilation"],
            "artist-credit": [
              { name: "Various Artists", artist: { id: "va-mbid", name: "Various Artists" } },
            ],
          },
        ],
      });
    }
    return originalFetch(input, init);
  };
  try {
    await withMetadataServer(
      (request, response) => {
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({
            albums: request.url?.startsWith("/v1/search/album")
              ? [
                  {
                    id: scoreMbid,
                    title: "Need for Speed: ProStreet (Original Video Game Score)",
                    artistId: "jxl",
                    artistName: "Junkie XL",
                    secondaryTypes: ["Soundtrack"],
                  },
                ]
              : [],
          }),
        );
      },
      async () => {
        const result = await searchAlbums("Need for Speed: ProStreet", 10, 0, [], "relevance", {
          includeMusicbrainz: true,
        });
        assert.deepEqual(
          result.items.map((album) => album.id),
          [soundtrackMbid, scoreMbid],
        );
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a song the catalogue puts on a single shows the one Library album that lists it", async (t) => {
  const recordingId = "44444444-4444-4444-8444-444444444441";
  const soundtrackMbid = "44444444-4444-4444-8444-444444444442";
  const albumMbid = "44444444-4444-4444-8444-444444444443";
  let albumTitle = "Colors of the Wind";
  t.onTestFinished(() => resetDatabase(db));
  const artist = libraryStore.upsertLibraryArtist({ identityKey: "name:judy", name: "Judy Kuhn" });
  const soundtrack = libraryStore.upsertLibraryAlbum({
    identityKey: `release-group:${soundtrackMbid}`,
    releaseGroupMbid: soundtrackMbid,
    artistId: artist.id,
    title: "Pocahontas",
    releaseDate: "1995-05-30",
  });
  const list = (title: string, mbid: string, trackNumber: number) => {
    const track = libraryStore.upsertLibraryTrack({ identityKey: `mbid:${mbid}`, mbid, title });
    libraryStore.linkLibraryAlbumTrack({ albumId: soundtrack.id, trackId: track.id, trackNumber });
    return track.id;
  };
  list("Colors of the Wind", recordingId, 11);
  const opener = list("The Virginia Company", "44444444-4444-4444-8444-444444444444", 1);

  await withMetadataServer(
    (_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          tracks: [
            {
              recordingId,
              title: "Colors of the Wind (original cast version)",
              artistId: "44444444-4444-4444-8444-444444444445",
              artistName: "Judy Kuhn",
              albumId: albumMbid,
              albumTitle,
            },
          ],
        }),
      );
    },
    async () => {
      const found = async (query: string) => {
        const { tracks } = await searchUnified(query);
        const { albumMbid, albumTitle, libraryAlbumId, inLibrary } = tracks[0]!;
        return { albumMbid, albumTitle, libraryAlbumId, inLibrary };
      };
      const picked = { albumMbid, albumTitle, libraryAlbumId: null, inLibrary: false };
      assert.deepEqual(await found("colors wind"), picked, "an album without music isn't owned");

      libraryStore.upsertLibraryMediaFile({
        trackId: opener,
        albumId: soundtrack.id,
        source: "aurral",
        path: "/library/pocahontas/01.flac",
        available: true,
      });
      assert.deepEqual(await found("colors wind"), {
        albumMbid: soundtrackMbid,
        albumTitle: "Pocahontas",
        libraryAlbumId: String(soundtrack.id),
        inLibrary: false,
      });

      albumTitle = "Disney Songs";
      assert.deepEqual(await found("colors of wind"), { ...picked, albumTitle });
    },
  );
});
