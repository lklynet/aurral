import assert from "node:assert/strict";
import { beforeEach, afterEach, test, vi } from "vite-plus/test";
import { guestRequest } from "../../frontend/src/hosted/guest/api.ts";
import { guestKey, readGuest } from "../../frontend/src/hosted/guest/storage.ts";
import { queryClient } from "../../frontend/src/queryClient.ts";
import { catalogArtwork } from "../../frontend/src/pages/library/CatalogFavorites.tsx";
import { getPlaylistArtworkUrl } from "../../frontend/src/utils/api/playlistUrls.ts";
import * as covers from "../../frontend/src/hosted/guest/playlistCover.ts";
import { guestArtworkScenarios } from "../perf/scenarios.ts";

const storage = new Map<string, string>();
const artistId = "a74b1b7f-71a5-4011-9441-d0b5e4122711";
const artist = { kind: "artist", id: artistId, name: "Radiohead" };
const request = (path: string, method = "GET", body?: unknown) =>
  guestRequest("/api/" + path, {
    method,
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
const root = "playlists/static-playlists";

beforeEach(() => {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
});
afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  storage.clear();
});

const mockCover = () =>
  vi.spyOn(covers, "renderGuestCover").mockResolvedValue("data:image/jpeg;base64,AA==");

test("guest playlists persist edits and membership order without sending playlist data over the network", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const tracks = ["Airbag", "Let Down"].map((trackName) => ({
    artistName: artist.name,
    artistMbid: artist.id,
    trackName,
    artworkUrl: "https://img.example/album.jpg",
  }));
  const created = await request(root, "POST", { name: "Drive", tracks });
  assert.equal(created.status, 200);
  const { playlistId } = await created.json();
  const path = root + "/" + playlistId;
  const jobIds = readGuest()
    .playlists[0]!.tracks.map((t) => t.id)
    .reverse();
  assert.equal((await request(path + "/track-order", "PUT", { jobIds })).status, 200);
  assert.equal((await request(path, "PUT", { name: "After hours" })).status, 200);
  queryClient.clear();
  const jobs = await (await request("playlists/jobs/" + playlistId)).json();
  assert.equal(jobs[0].trackName, "Let Down");
  assert.equal(readGuest().playlists[0]?.tracks[0]?.artworkUrl, tracks[0]?.artworkUrl);
  assert.equal(jobs[0].status, "saved");
  assert.equal(readGuest().playlists[0]?.name, "After hours");
  await request(path + "/track-moves", "POST", { jobIds: [jobIds[0]], target: { name: "Quiet" } });
  const [quiet, drive] = readGuest().playlists;
  assert.equal(quiet?.tracks[0]?.trackName, "Let Down");
  assert.equal(drive?.tracks.length, 1);
  await request(path, "DELETE");
  assert.deepEqual(
    readGuest().playlists.map((p) => p.name),
    ["Quiet"],
  );
  assert.equal(fetch.mock.calls.length, 0);
});

test("an unreadable guest collection is never overwritten by an edit", async () => {
  storage.set(guestKey, "broken");
  assert.equal((await request(root, "POST", { name: "New playlist" })).status, 507);
  assert.equal(storage.get(guestKey), "broken");
});

test.each(guestArtworkScenarios)(
  "a guest playlist and its rows share one public lookup for $source",
  async ({ track, source, image }) => {
    const render = mockCover();
    const cover = "https://images.example.org/parachutes.jpg";
    const fetch = vi.fn(async (url: string) => {
      assert.equal(url, source);
      return Response.json(
        track.albumMbid
          ? { id: track.albumMbid, title: "Parachutes", cover }
          : { id: track.artistMbid, name: "Coldplay", images: [{ kind: "Poster", url: cover }] },
      );
    });
    vi.stubGlobal("fetch", fetch);
    const song = { artistName: "Coldplay", trackName: "Yellow", ...track };
    const { playlistId } = await (
      await request(root, "POST", { name: "Private", tracks: [song] })
    ).json();
    const saved = storage.get(guestKey);
    const status = await (await request("playlists/status")).json();
    const [job] = await (await request("playlists/jobs/" + playlistId)).json();
    const headerUrl = getPlaylistArtworkUrl(playlistId, status.staticPlaylists[0].artworkRevision);
    assert.equal(job.artworkUrl, image);
    assert.equal(fetch.mock.calls.length, 0);
    const [header, row] = await Promise.all([
      guestRequest(headerUrl, {}),
      guestRequest(job.artworkUrl, {}),
    ]);
    assert.equal(header.status, 200);
    assert.equal(row.headers.get("Location"), cover);
    assert.equal(render.mock.calls[0]?.[0].title, "Private");
    assert.equal(render.mock.calls[0]?.[1], cover);
    assert.equal((await guestRequest(job.artworkUrl, {})).headers.get("Location"), cover);
    assert.equal(fetch.mock.calls.length, 1);
    assert.equal(storage.get(guestKey), saved);
  },
);

test("For you reuses public documents, responds to local favorites and respects hidden artists", async () => {
  const other = { id: crypto.randomUUID(), name: "The Smile", score: 0.9 };
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    assert.equal(init.credentials, "omit");
    if (url === "/catalog/artist/" + artistId)
      return Response.json({ ...artist, similar: [other] });
    assert.match(url, /^\/catalog\/genre\//);
    return Response.json({ name: "Rock", artists: [artist] });
  });
  vi.stubGlobal("fetch", fetch);
  const home = async () => (await request("discover")).json();
  assert.equal((await home()).recommendations[0].id, artistId);
  const count = fetch.mock.calls.length;
  await home();
  assert.equal(fetch.mock.calls.length, count);
  const image = "https://images.example.org/artist.jpg";
  const favorite = { item: { ...artist, image }, starred: true };
  await request("discover/favorites", "PUT", favorite);
  await request("discover/favorites", "PUT", favorite);
  assert.equal(readGuest().favorites.length, 1);
  assert.equal(fetch.mock.calls.length, count);
  assert.equal(readGuest().favorites[0]?.image, image);
  assert.equal((await home()).recommendations[0].id, other.id);
  await request("discover/feedback", "POST", {
    action: "block_artist",
    artistId: other.id,
    artistName: other.name,
  });
  assert.deepEqual((await home()).recommendations, []);
  assert.equal(fetch.mock.calls.length, count + 1);
});

test("published editions and Featuring use the same versioned editorial index", async () => {
  const render = mockCover();
  const version = "0123456789abcdef0";
  const edition = {
    id: "essentials-rock",
    name: "Rock Essentials",
    archetype: "essentials",
    coverStyle: "essentials",
    tier: 1,
    channels: ["rock"],
    genres: ["rock"],
    trackCount: 1,
    image: null,
    version,
  };
  const track = {
    artistId,
    artistName: artist.name,
    recordingId: crypto.randomUUID(),
    albumId: crypto.randomUUID(),
    title: "Airbag",
    albumTitle: "OK Computer",
    durationMs: 282000,
    genres: ["rock"],
    cover: null,
    year: 1997,
  };
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    seen.push(url);
    if (url === "/catalog/editorial")
      return Response.json({
        version: 2,
        channels: [{ key: "rock", name: "Rock" }],
        moods: [],
        moments: [],
        playlists: [edition],
      });
    if (url === "/catalog/editorial-artists/a7")
      return Response.json({ artists: { [artistId]: { [edition.id]: version } } });
    assert.equal(url, "/catalog/editorial/essentials-rock/0?v=" + version);
    return Response.json({ version, tracks: [track] });
  });
  const list = await (await request("discover/playlists/discovery/" + edition.id)).json();
  assert.equal(list.tracks[0].trackMbid, track.recordingId);
  assert.match(list.artworkUrl, /^\/api\/discover\/playlists\/discovery\/essentials-rock\/cover/);
  const featuring = await (await request("artists/" + artistId + "/playlists")).json();
  assert.equal(featuring.playlists[0].id, edition.id);
  assert.equal(featuring.playlists[0].artworkUrl, list.artworkUrl);
  assert.equal((await guestRequest(list.artworkUrl, {})).status, 200);
  assert.equal(render.mock.calls[0]?.[0].layout, "portrait");
  assert.equal(render.mock.calls[0]?.[0].title, edition.name);
  assert.equal(render.mock.calls[0]?.[1], null);
  assert.equal(seen.length, 3);
});

test("community cards, details and favorites use the same cover without loading track lists for cards", async () => {
  const render = mockCover();
  const image = "https://images.example.org/artist.jpg";
  const id = crypto.randomUUID();
  const albumMbid = crypto.randomUUID();
  const title = "Festival";
  const track = { artistName: artist.name, title: "Airbag", albumMbid };
  const fetch = vi.fn(async (path: string) => {
    if (path === "/catalog/search?q=radiohead")
      return Response.json({ artists: [{ ...artist, image }], albums: [], tracks: [] });
    if (path === "/catalog/community")
      return Response.json({
        playlists: [
          { id, title, handle: "listener", artist: artist.name, trackCount: 1, publishedAt: 1 },
        ],
      });
    assert.equal(path, "/catalog/community/" + id);
    return Response.json({
      id,
      handle: "listener",
      manifest: { version: 1, kind: "playlist", title, tracks: [track] },
    });
  });
  vi.stubGlobal("fetch", fetch);
  const path = "discover/playlists/community";
  const [card] = (await (await request(path)).json()).playlists;
  assert.equal(fetch.mock.calls.length, 1);
  assert.equal(card.artworkUrl, "/api/" + path + "/" + id + "/cover");
  assert.equal((await guestRequest(card.artworkUrl, {})).status, 200);
  assert.equal(render.mock.calls[0]?.[0].title, title);
  assert.equal(render.mock.calls[0]?.[1], image);
  assert.deepEqual(
    fetch.mock.calls.map(([path]) => path),
    ["/catalog/community", "/catalog/search?q=radiohead"],
  );
  const detail = await (await request(path + "/" + id)).json();
  assert.equal(detail.artworkUrl, card.artworkUrl);
  assert.equal(
    detail.tracks[0].artworkUrl,
    "/api/artists/release-group/" + albumMbid + "/cover/image",
  );
  await request("discover/favorites", "PUT", {
    item: { kind: "playlist", ...card },
    starred: true,
  });
  const favorites = await (await request("library/favorites/page")).json();
  assert.equal(catalogArtwork(favorites.entries[0].item), card.artworkUrl);
  await guestRequest(detail.artworkUrl, {});
  assert.equal(fetch.mock.calls.length, 3);
});

test("album search uses native filters and sorting on the same cached catalog response", async () => {
  const fetch = vi.fn(async () =>
    Response.json({
      artists: [],
      tracks: [],
      albums: [
        { id: "a", title: "Love", type: "Album", releaseDate: "1990" },
        { id: "b", title: "Love II", type: "Album", releaseDate: "2002" },
        { id: "c", title: "Love EP", type: "EP", releaseDate: "2024" },
      ],
    }),
  );
  vi.stubGlobal("fetch", fetch);
  await request("search/unified?q=love");
  const response = await request(
    "search?scope=album&q=Love&sort=dateDesc&releaseTypes=Album&limit=1",
  );
  const page = await response.json();
  assert.equal(page.count, 2);
  assert.equal(page.hasMore, true);
  assert.deepEqual(
    page.items.map((album: { id: string }) => album.id),
    ["b"],
  );
  assert.equal(fetch.mock.calls.length, 1);
});

test("local playlist and track search works without access to the public catalog", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await request(root, "POST", {
    name: "Late nights",
    tracks: [{ artistName: artist.name, trackName: "Let Down" }],
  });
  const matches = async (query: string) =>
    (await (await request("search/library?q=" + query)).json()).playlists;
  assert.equal((await matches("night"))[0]?.name, "Late nights");
  assert.deepEqual((await matches("radiohead"))[0]?.trackMatch, { title: "Let Down", count: 1 });
  assert.equal(fetch.mock.calls.length, 0);
});

test("guest charts use the selected country, batch links, and reuse the same public feeds", async () => {
  const albumId = crypto.randomUUID();
  const entry = { id: "42", name: "Airbag", artistName: artist.name, artistId: "77" };
  const fetch = vi.fn(async (url: string) => {
    if (url === "/catalog/editorial") return new Response(null, { status: 404 });
    if (url.startsWith("/catalog/chart-ids?")) {
      return Response.json({
        ids: { "apple-album:21": { artistId, albumId }, "apple-artist:77": { artistId } },
      });
    }
    const album = { ...entry, id: "21", name: "OK Computer", genres: [{ name: "Rock" }] };
    return Response.json({
      feed: { results: url.endsWith("/albums") ? [album] : [entry, entry, { name: "Unknown" }] },
    });
  });
  vi.stubGlobal("fetch", fetch);
  const top = async () => (await request("discover/trending")).json();
  const charts = await top();
  assert.equal(charts.regionChoice, "001");
  assert.equal(charts.songs.playlistName, "Top Worldwide");
  assert.equal(charts.songs.items.length, 1);
  assert.equal(charts.songs.items[0].owned, null);
  assert.equal(charts.songs.items[0].artistMbid, artistId);
  assert.match(charts.songs.items[0].preview_url, /^\/catalog\/preview\?/);
  assert.equal(charts.artists[0].mbid, artistId);
  assert.equal(charts.albums[0].mbid, albumId);
  assert.equal(charts.genreShare.genres[0].name, "Rock");
  assert.equal(fetch.mock.calls.length, 4);
  await top();
  assert.equal(fetch.mock.calls.length, 4);
  const setCountry = (region: string) => request("discover/trending/region", "PUT", { region });
  assert.equal((await setCountry("ZZ")).status, 400);
  assert.equal((await setCountry("GB")).status, 200);
  assert.equal((await top()).regionChoice, "GB");
  assert.equal(fetch.mock.calls.length, 6);
  assert.deepEqual(
    fetch.mock.calls
      .slice(-2)
      .map(([url]) => url)
      .sort(),
    ["/catalog/charts/gb/albums", "/catalog/charts/gb/songs"],
  );
});

test("nearby shows match local saves, keep only the rounded area in catalog requests and clear the location", async () => {
  const event = {
    id: "tx",
    eventName: "Radiohead",
    url: "https://tickets.example/show",
    image: null,
    date: "2099-11-01",
    time: null,
    dateTime: null,
    venueName: "Hall",
    city: "Austin",
    region: "TX",
    latitude: 30.13,
    longitude: -97.14,
    artists: [{ name: artist.name, mbid: artistId }],
  };
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    assert.equal(init.credentials, "omit");
    if (url === "/catalog/location") {
      assert.equal(init.method, "POST");
      assert.equal(JSON.parse(String(init.body)).zip, "78702");
      return Response.json({
        source: "zip",
        resolved: true,
        postalCode: "78702",
        city: "Austin",
        region: "Texas",
        regionCode: "TX",
        countryCode: "US",
        latitude: 30.15,
        longitude: -97.12,
      });
    }
    if (url.startsWith("/catalog/genre/"))
      return Response.json({ name: "Rock", artists: [artist] });
    if (url === "/catalog/artist/" + artistId) return Response.json(artist);
    assert.ok(
      ["/catalog/shows?lat=30&lon=-97", "/catalog/shows?artist=" + artistId].includes(url),
      url,
    );
    return Response.json({
      shows: [
        event,
        { ...event, id: "gone", date: "2021-12-12" },
        { ...event, id: "far", latitude: 45 },
      ],
    });
  });
  vi.stubGlobal("fetch", fetch);
  const nearby = async () => (await request("discover/nearby-shows")).json();
  const dates = async () => (await request("artists/" + artistId + "/shows")).json();
  const choose = (body: object) => request("discover/nearby-shows/location", "PUT", body);
  assert.equal((await nearby()).location, null);
  assert.equal(fetch.mock.calls.length, 0);
  assert.equal((await dates()).shows[0].near, false);
  await request("discover/favorites", "PUT", { item: artist, starred: true });
  assert.equal((await choose({ mode: "zip", zip: "78702" })).status, 200);
  const data = await nearby();
  assert.equal(data.location.city, "Austin");
  assert.deepEqual(
    data.shows.map((s: { id: string }) => s.id),
    ["tx"],
  );
  assert.deepEqual(data.shows[0].sourceTypes, ["library"]);
  assert.equal((await dates()).shows[0].near, true);
  await request("discover/favorites", "PUT", { item: artist, starred: false });
  await request(root, "POST", {
    name: "Gig picks",
    tracks: [{ artistName: artist.name, trackName: "Airbag" }],
  });
  assert.deepEqual((await nearby()).shows[0].sourceTypes, ["library"]);
  fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
  assert.equal((await choose({ mode: "zip", zip: "00000" })).status, 400);
  assert.equal((await nearby()).location.city, "Austin");
  const calls = fetch.mock.calls.length;
  await nearby();
  await choose({ mode: "none" });
  assert.equal((await dates()).shows[0].near, false);
  assert.equal((await nearby()).location, null);
  assert.equal(storage.get(guestKey)?.includes("78702"), false);
  assert.equal(fetch.mock.calls.length, calls);
});

test("a chart album without provider IDs resolves from the public catalog by artist and title", async () => {
  const albumId = crypto.randomUUID();
  vi.stubGlobal("fetch", async () =>
    Response.json({
      artists: [artist],
      albums: [
        {
          id: crypto.randomUUID(),
          artistName: "Another artist",
          title: "OK Computer",
          artistId: crypto.randomUUID(),
        },
        { id: albumId, artistName: artist.name, title: "OK Computer", artistId },
      ],
      tracks: [],
    }),
  );
  const result = await request("discover/playlists/links?artist=Radiohead&album=OK+Computer");
  assert.deepEqual(await result.json(), { artistMbid: artistId, albumMbid: albumId });
});

test("genre charts load on demand and keep the catalog links when Apple charts are down", async () => {
  const version = "20000000000000001";
  const track = {
    recordingId: crypto.randomUUID(),
    artistId,
    artistName: artist.name,
    title: "Airbag",
    albumId: crypto.randomUUID(),
    albumTitle: "OK Computer",
    durationMs: 282000,
    cover: null,
    year: 1997,
    genres: ["rock"],
  };
  const entry = {
    id: "pulse-fresh-rock",
    name: "Rock",
    archetype: "fresh",
    tier: 1,
    channels: ["rock"],
    genres: ["rock"],
    trackCount: 1,
    image: "https://img.example/rock.jpg",
    version,
  };
  const fetch = vi.fn(async (url: string) => {
    if (url === "/catalog/editorial")
      return Response.json({
        version: 2,
        channels: [{ key: "rock", name: "Rock" }],
        moods: [],
        moments: [],
        playlists: [entry],
      });
    if (url === "/catalog/editorial/" + entry.id + "/2?v=" + version)
      return Response.json({ version, tracks: [track] });
    if (url === "/catalog/fresh-releases")
      return Response.json({
        releases: [
          {
            id: track.albumId,
            title: track.albumTitle,
            artistIds: [artistId],
            artistName: artist.name,
            releaseDate: "1997-05-21",
          },
        ],
      });
    if (url === "/catalog/charts/us/songs")
      return Response.json({
        feed: { results: [{ id: "11", name: "Airbag", artistName: artist.name }] },
      });
    return new Response(null, { status: 502 });
  });
  vi.stubGlobal("fetch", fetch);
  const top = async () => (await request("discover/trending")).json();
  const charts = await top();
  assert.equal(charts.genres[0].name, "Rock");
  assert.ok(!fetch.mock.calls.some(([path]) => path.startsWith("/catalog/editorial/")));
  const pop = await (await request("discover/trending/genres/1")).json();
  assert.equal(pop.items[0].artistMbid, artistId);
  assert.equal(pop.items[0].albumMbid, track.albumId);
  assert.equal(pop.items[0].trackMbid, track.recordingId);
  assert.match(pop.items[0].preview_url, /^\/catalog\/preview\?/);
  assert.equal(charts.albums[0].mbid, track.albumId);
  assert.equal(charts.albums[0].artistMbid, artistId);
  assert.ok(!fetch.mock.calls.some(([path]) => path.startsWith("/catalog/chart-ids")));
});
