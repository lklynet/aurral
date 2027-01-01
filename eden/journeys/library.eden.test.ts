import assert from "node:assert/strict";
import * as v from "valibot";
import { test } from "vite-plus/test";
import { music } from "../catalogue/fixtures.ts";
import { subsonic } from "../seed.ts";
import { LOGIN } from "../state.ts";
import { api, aurralRows, getJson, ports, until } from "./eden.ts";

const answer = <Entries extends v.ObjectEntries>(entries: Entries) =>
  v.object({ "subsonic-response": v.looseObject({ status: v.literal("ok"), ...entries }) });

test("a Subsonic client browses the seeded Library and plays a track", async () => {
  const artists = v
    .parse(
      answer({
        artists: v.looseObject({
          index: v.array(v.looseObject({ artist: v.array(v.looseObject({ name: v.string() })) })),
        }),
      }),
      await subsonic(ports, LOGIN, "getArtists", []),
    )
    ["subsonic-response"].artists.index.flatMap((letter) => letter.artist);
  assert.ok(artists.length > 50);

  const found = v.parse(
    answer({
      searchResult3: v.looseObject({
        song: v.array(v.looseObject({ id: v.string(), duration: v.number() })),
      }),
    }),
    await subsonic(ports, LOGIN, "search3", [
      ["query", "Radiohead"],
      ["songCount", "1"],
      ["artistCount", "0"],
      ["albumCount", "0"],
    ]),
  )["subsonic-response"].searchResult3.song[0];
  assert.ok(found && found.duration > 0);

  const played = v.parse(
    answer({ albumList2: v.looseObject({ album: v.array(v.looseObject({ id: v.string() })) }) }),
    await subsonic(ports, LOGIN, "getAlbumList2", [
      ["type", "frequent"],
      ["size", "10"],
    ]),
  )["subsonic-response"].albumList2.album;
  assert.equal(played.length, 10);

  const stream = await fetch(
    `http://127.0.0.1:${ports.aurralApi}/rest/stream?${new URLSearchParams({
      u: LOGIN.username,
      p: LOGIN.password,
      v: "1.16.1",
      c: "eden",
      id: found.id,
    })}`,
    { headers: { range: "bytes=0-3" } },
  );
  assert.equal(stream.status, 206);
  assert.equal(await stream.text(), "fLaC");
});

test("an artist, album and song with two names are found by either one", async () => {
  const either = [
    { artist: "Japanese Breakfast", album: "Jubilee", song: "Paprika" },
    { artist: "ジャパニーズ・ブレックファスト", album: "ジュビリー", song: "パプリカ" },
  ];
  const page = v.looseObject({
    artist: v.optional(v.array(v.looseObject({ name: v.string() })), []),
    album: v.optional(v.array(v.looseObject({ name: v.string() })), []),
    song: v.optional(v.array(v.looseObject({ title: v.string() })), []),
  });
  const find = async (query: string) =>
    v.parse(
      answer({ searchResult3: page }),
      await subsonic(ports, LOGIN, "search3", [["query", query]]),
    )["subsonic-response"].searchResult3;
  await until(
    "the Library to learn the original names",
    async () => (await find("ジュビリー")).album.length > 0,
  );
  for (const { artist, album, song } of either) {
    assert.ok((await find(artist)).artist.some(({ name }) => name === "Japanese Breakfast"));
    assert.ok((await find(album)).album.some(({ name }) => name === "Jubilee"));
    assert.ok((await find(song)).song.some(({ title }) => title === "Paprika"));
  }
});

test("search, lyrics, discovery and charts fill from Eden's catalogue", async () => {
  const search = v.parse(
    v.looseObject({ top: v.looseObject({ type: v.string(), name: v.string() }) }),
    await api.get("/search/unified?q=daft+punk&limit=5"),
  );
  assert.deepEqual(search.top, { ...search.top, type: "artist", name: "Daft Punk" });

  const { lyrics } = v.parse(
    v.looseObject({
      lyrics: v.looseObject({ synced: v.boolean(), lines: v.array(v.looseObject({})) }),
    }),
    await api.get("/lyrics?artist=Radiohead&title=Airbag"),
  );
  assert.equal(lyrics.synced, true);
  assert.ok(lyrics.lines.length > 5);

  const page = v.looseObject({ recommendations: v.array(v.unknown()) });
  await until("discovery to recommend artists", async () => {
    return v.parse(page, await api.get("/discover")).recommendations.length > 0;
  });

  const charts = v.looseObject({
    songs: v.nullable(v.looseObject({ items: v.array(v.looseObject({ trackName: v.string() })) })),
    genres: v.array(v.unknown()),
  });
  await until(
    "the trending charts to fill",
    async () => {
      const trending = v.parse(charts, await api.get("/discover/trending"));
      return (
        trending.songs?.items[0]?.trackName === music.hits[0]?.title && trending.genres.length > 0
      );
    },
    240_000,
  );
});

test("a saved Library song brings its related recordings into the playlist", async () => {
  const seed = aurralRows(
    `SELECT id AS libraryTrackId, artist_name AS artistName, title AS trackName,
            mbid AS trackMbid, artist_mbid AS artistMbid
     FROM library_tracks WHERE artist_name = 'Radiohead' AND title = 'Idioteque'`,
  )[0];
  assert.ok(seed?.trackMbid);
  const related = v.parse(
    v.object({ tracks: v.array(v.object({ recordingId: v.string() })) }),
    await getJson(`http://127.0.0.1:${ports.metadata}/v1/recording/${seed.trackMbid}/similar`),
  );
  const { playlistId } = v.parse(
    v.object({ playlistId: v.string() }),
    await api.post("/playlists/static-playlists", { name: "Related songs", tracks: [seed] }),
  );
  const path = `/playlists/static-playlists/${playlistId}`;
  const status = v.object({
    staticPlaylists: v.array(v.object({ id: v.string(), trackCount: v.number() })),
  });
  await until("the playlist to show its saved song", async () => {
    const { staticPlaylists } = v.parse(status, await api.get("/playlists/status"));
    return staticPlaylists.some(
      (playlist) => playlist.id === playlistId && playlist.trackCount === 1,
    );
  });
  try {
    const { tracks } = v.parse(
      v.object({ tracks: v.array(v.object({ trackMbid: v.nullable(v.string()) })) }),
      await api.get(`${path}/recommendations?limit=10`),
    );
    assert.equal(tracks.length, 10);
    assert.equal(tracks[0]?.trackMbid, related.tracks[0]?.recordingId);
    assert.ok(tracks.every((track) => track.trackMbid !== seed.trackMbid));
  } finally {
    await api.request("DELETE", path);
  }
});
