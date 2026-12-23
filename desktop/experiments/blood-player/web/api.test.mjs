import { test } from "node:test";
import assert from "node:assert/strict";
import "./api.js";

const { request, present, write } = globalThis.AurralPages;
const page = (route, id = "", query = "") => [route, "1", "0", "false", id, query];
await test("Library queries keep structured filters separate from user text", () => {
  const url = new URL(request(page("genre", "Noise & drone", "a/b ?q=1")), "http://localhost");
  assert.equal(url.searchParams.get("query"), "a/b ?q=1");
  assert.equal(url.searchParams.get("genre"), "Noise & drone");
  assert.equal(url.searchParams.get("kind"), "tracks");
  assert.equal(url.searchParams.get("pageSize"), "100");
  assert.equal(request(page("search", "", "a")), null);
  assert.throws(() => request(page("unknown")));
});
await test("a queue restored from a playlist uses the same Library identity and stream", () => {
  const [header, row] = present(page("playlist", "p"), [
    {
      id: "job-id",
      libraryAlbumId: "7449",
      libraryTrackId: "6828",
      artistName: "Radiohead",
      trackName: "Airbag",
      albumName: "OK Computer",
      durationMs: 284400,
    },
  ]).split("\n");
  assert.equal(header, "1\ttracks");
  const columns = row.split("\t");
  assert.equal(columns.length, 14);
  assert.equal(columns[11], "job-id");
  assert.deepEqual(columns.slice(0, 6), [
    "6828",
    "7449",
    "284400",
    "Airbag",
    "Radiohead",
    "OK Computer",
  ]);
  assert.equal(columns[10], "/library/stream/7449/6828");
});
await test("catalog names cannot insert rows or change an action", () => {
  const result = present(page("artists"), { total: 1, artists: [{ id: 4, name: "A\nB\tC" }] });
  assert.equal(result.split("\n").length, 2);
  const fields = result.split("\n")[1].split("\t");
  assert.equal(fields[3], "A B C");
  assert.equal(fields[8], "artist");
});
await test("playlist and flow creation never request missing files in Eden", () => {
  const playlist = write("playlist\tOne\n1\t2\tArtist\tTrack\tAlbum\t4000");
  assert.equal(playlist.body.downloadMissing, false);
  assert.equal(playlist.body.tracks[0].libraryTrackId, "2");
  assert.equal(write("flow\tflow-id").body.autoDownload, false);
  assert.throws(() => write("playlist\t   "));
});
await test("reported listening progress only includes the stream path on now playing", () => {
  const fields = "\t2\t1\tTrack\tArtist\tAlbum\t40000\t/library/stream/1/2";
  const start = write("listening" + fields);
  const end = write("played" + fields);
  assert.equal(start.path, "/play-events/now-playing");
  assert.equal(start.body.streamPath, "/library/stream/1/2");
  assert.equal(end.path, "/play-events");
  assert.equal(end.body.streamPath, undefined);
});
await test("Discover uses the matched genre, ownership and stable playlist artwork", () => {
  const fields = present(page("discover"), {
    discover: {
      topGenres: ["rock"],
      recommendations: [
        { id: "p", name: "Prince", tags: ["rock"], matchedTags: ["alternative hip hop"] },
      ],
    },
    libraryLookup: { p: true },
  })
    .split("\n")[2]
    .split("\t");
  assert.equal(fields[4], "Alternative Hip Hop");
  assert.equal(fields[6], "1");
  assert.equal(globalThis.AurralPages.art(Number(fields[1])), "/artists/p/image?w=200");
  const sidebar = (ids) =>
    present(page("sidebar"), { staticPlaylists: ids.map((id) => ({ id, name: id })) })
      .split("\n")
      .slice(1)
      .map((row) => Number(row.split("\t")[1]));
  const [first, second] = sidebar(["a", "b"]);
  assert.deepEqual(sidebar(["b", "a"]), [second, first]);
  assert.equal(globalThis.AurralPages.art(first), "/playlists/artwork/a");
});
await test("Library overview preserves rail order and ignores missing albums", () => {
  const data = {
    albums: [
      { id: "2", title: "Two" },
      { id: "1", title: "One" },
    ],
    rails: { played: ["1", "3", "2"], newest: [], released: [], plays: [], random: [] },
  };
  const rows = present(page("overview"), data).split("\n");
  assert.equal(rows[1].split("\t")[0], "2");
  assert.deepEqual(
    rows.slice(2).map((row) => row.split("\t")[3]),
    ["One", "Two"],
  );
});
await test("Favorites preserve server ordering across albums, songs and catalog entries", () => {
  const args = page("favorites", "albums");
  assert.match(request(args), /favorites\/page\?type=albums&page=1/);
  const library = {
    artists: [],
    albums: [
      {
        id: 17,
        releaseGroupMbid: "release-id",
        title: "Record",
        albumArtist: "Singer",
        userFavorite: true,
        identityKey: "release-group:release-id",
      },
    ],
    tracks: [
      {
        id: 3,
        title: "Title",
        artistName: "Singer",
        files: [{ available: true, albumId: 17 }],
        identityKey: "recording:r",
        userFavorite: true,
      },
    ],
  };
  const entries = [
    { kind: "albums", id: 17 },
    { kind: "catalog", item: { kind: "artist", id: "artist-id", name: "Artist" } },
    { kind: "tracks", id: 3 },
  ];
  const rows = present(page("favorites"), { total: 3, entries, pages: [library] })
    .split("\n")
    .slice(1)
    .map((row) => row.split("\t"));
  assert.deepEqual(
    rows.map((r) => r[3]),
    ["Record", "Artist", "Title"],
  );
  assert.equal(rows[0][7], "album:release-group:release-id");
  assert.equal(rows[0][9], "release-id");
  assert.equal(rows[2][7], "song:recording:r");
  assert.equal(rows[2][10], "/library/stream/17/3");
});
await test("shuffle refill uses a separate exclusion list and keeps the original filters", () => {
  const args = [...page("random", "favorites", "A, B"), "12,13,"];
  const { body } = request(args);
  assert.deepEqual(body.exclude, ["12", "13"]);
  assert.equal(body.favorite, true);
  assert.equal(body.query, "A, B");
  const data = { tracks: [{ title: "One", streamPath: "/library/stream/42/7" }], hasMore: true };
  assert.equal(present(args, data).split("\n")[0], "2\ttracks");
  assert.equal(present(args, { ...data, hasMore: false }).split("\n")[0], "1\ttracks");
});
await test("lyrics keep timing and all verses, including zero and untimed lines", () => {
  const lines = Array.from({ length: 110 }, (_, i) => ({ value: "line " + i, start: i * 1234 }));
  lines.push({ value: "end" });
  const rows = present(page("lyrics"), { lyrics: { lines } }).split("\n");
  assert.equal(rows.length, 112);
  assert.equal(rows[1].split("\t")[8], "seek");
  assert.equal(rows[2].split("\t")[2], "1234");
  assert.equal(rows.at(-1).split("\t")[8], "");
});
await test("playlist actions verify membership, keep files and only reorder supplied job ids", () => {
  const { confirmed } = globalThis.AurralPages;
  const append = write("append\tp\n7\t21\tArtist\tTitle\tAlbum\t3000");
  const jobs = [{ id: "job2", libraryTrackId: 21 }];
  assert.equal(confirmed(append.confirm, []), false);
  assert.equal(confirmed(append.confirm, jobs), true);
  const remove = write("unlist\tp\tjob2");
  assert.equal(remove.path, "/playlists/static-playlists/p/tracks/job2");
  assert.equal(remove.method, "DELETE");
  assert.equal(confirmed(remove.confirm, jobs), false);
  assert.equal(confirmed(remove.confirm, []), true);
  const order = write("reorder\tp\njob2\njob1");
  assert.equal(order.method, "PUT");
  assert.deepEqual(order.body.jobIds, ["job2", "job1"]);
});
await test("playlist grid follows name and creation sort with stable artwork", () => {
  const data = {
    staticPlaylists: [
      { id: "p", name: "A", createdAt: 2, trackCount: 2, ownerUsername: "test" },
      { id: "q", name: "Z", createdAt: 1, trackCount: 1, ownerUsername: "test" },
    ],
  };
  const first = present(page("playlists"), data).split("\n");
  assert.equal(first[0], "2\tgrid");
  assert.equal(first[1].split("\t")[4], "test · 1 track");
  const sorted = present(["playlists", "1", "1", "false", "", ""], data).split("\n");
  assert.equal(sorted[1].split("\t")[3], "A");
  assert.equal(first[1].split("\t")[1], sorted[2].split("\t")[1]);
  const flow = write("customFlow\tMy mix\tmix\t25\t1");
  assert.deepEqual(flow.body.mix, { mix: 25 });
  assert.equal(flow.body.autoDownload, false);
});
