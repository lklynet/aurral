import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { buildM3u, parseM3u } from "../../lib/m3u.ts";

test("reads artist and title from EXTINF and skips duplicates", () => {
  const { tracks, skipped, name } = parseM3u(
    [
      "\uFEFF#EXTM3U",
      "#PLAYLIST:Road Trip",
      "#EXTINF:215,Boards of Canada - Roygbiv",
      "../Boards of Canada/Music Has the Right to Children/05 Roygbiv.flac",
      "#EXTINF:-1,boards of canada - roygbiv",
      "C:\\Music\\other.mp3",
    ].join("\r\n"),
  );
  assert.equal(name, "Road Trip");
  assert.deepEqual(tracks, [
    {
      artistName: "Boards of Canada",
      trackName: "Roygbiv",
      albumName: "Music Has the Right to Children",
      durationMs: 215_000,
      path: null,
    },
  ]);
  assert.equal(skipped, 1);
});

test("falls back to the Artist/Album/Track folder layout", () => {
  const { tracks } = parseM3u(
    [
      "/music/Aphex Twin/Syro/01 - minipops 67 [120.2][source field mix].flac",
      "file:///music/Burial/Untrue/1-02%20Archangel.mp3",
      "Burial - Near Dark.mp3",
    ].join("\n"),
  );
  assert.deepEqual(
    tracks.map((track) => [track.artistName, track.trackName, track.albumName]),
    [
      ["Aphex Twin", "minipops 67 [120.2][source field mix]", "Syro"],
      ["Burial", "Archangel", "Untrue"],
      ["Burial", "Near Dark", null],
    ],
  );
});

test("uses EXTART and EXTALB and skips entries it cannot name", () => {
  const { tracks, skipped } = parseM3u(
    [
      "#EXTINF:180,Windowlicker",
      "#EXTART:Aphex Twin",
      "#EXTALB:Windowlicker",
      "track.flac",
      "https://stream.example/radio",
      "untitled.mp3",
    ].join("\n"),
  );
  assert.deepEqual(tracks, [
    {
      artistName: "Aphex Twin",
      trackName: "Windowlicker",
      albumName: "Windowlicker",
      durationMs: 180_000,
      path: null,
    },
  ]);
  assert.equal(skipped, 2);
});

test("keeps a title with a dash when EXTART names the artist", () => {
  const { tracks } = parseM3u(
    [
      "#EXTART:Wilco",
      "#EXTINF:200,Love - Part II",
      "a.mp3",
      "#EXTART:Wilco",
      "#EXTINF:200,wilco - Jesus, Etc.",
      "b.mp3",
    ].join("\n"),
  );
  assert.deepEqual(
    tracks.map((track) => [track.artistName, track.trackName]),
    [
      ["Wilco", "Love - Part II"],
      ["Wilco", "Jesus, Etc."],
    ],
  );
});

test("keeps absolute file paths so Library files can be matched exactly", () => {
  const { tracks } = parseM3u(
    [
      "#EXTINF:172,N.E.R.D. - Thrasher",
      '"/data/downloads/aurral/N.E.R.D/Fly or Die [Clean]/09 Thrasher.mp3"',
      "file:///music/Burial/Untrue/1-02%20Archangel.mp3",
    ].join("\n"),
  );
  assert.deepEqual(
    tracks.map((track) => [track.artistName, track.trackName, track.path]),
    [
      ["N.E.R.D.", "Thrasher", "/data/downloads/aurral/N.E.R.D/Fly or Die [Clean]/09 Thrasher.mp3"],
      ["Burial", "Archangel", "/music/Burial/Untrue/1-02 Archangel.mp3"],
    ],
  );
});

test("reads escaped characters in names and leaves file paths alone", () => {
  const { name, tracks, skipped } = parseM3u(
    [
      "#PLAYLIST:Rock &amp; Roll",
      "#EXTALB:Love &#x26; War",
      "#EXTART:Maddie &amp; Tae",
      "#EXTINF:200,Die from a &quot;Broken&quot; Heart",
      "a.mp3",
      '#EXTINF:200,Maddie & Tae - Die from a "Broken" Heart',
      "b.mp3",
      "/music/Maddie &amp; Tae/Start Here/01 - Can&#39;t &lt;3.mp3",
      "#EXTALB:R&B &amp;quot;Hits&amp;quot;",
      "#EXTART:AT&T &Sons;",
      "#EXTINF:200,Q&A &lt3 &#10; &#55296; &#1114112;",
      "c.mp3",
      "#EXTART:Dan &amp; Shay",
      "#EXTINF:200,Dan & Shay - Tequila",
      "d.mp3",
      "/music/Dan & Shay/Dan &#0038; Shay/Dan &amp; Shay - Speechless.mp3",
    ].join("\n"),
  );
  assert.equal(name, "Rock & Roll");
  assert.deepEqual(
    tracks.map((track) => [track.artistName, track.trackName, track.albumName, track.path]),
    [
      ["Maddie & Tae", 'Die from a "Broken" Heart', "Love & War", null],
      [
        "Maddie & Tae",
        "Can't <3",
        "Start Here",
        "/music/Maddie &amp; Tae/Start Here/01 - Can&#39;t &lt;3.mp3",
      ],
      ["AT&T &Sons;", "Q&A &lt3 &#10; &#55296; &#1114112;", "R&B &quot;Hits&quot;", null],
      ["Dan & Shay", "Tequila", null, null],
      [
        "Dan & Shay",
        "Speechless",
        "Dan & Shay",
        "/music/Dan & Shay/Dan &#0038; Shay/Dan &amp; Shay - Speechless.mp3",
      ],
    ],
  );
  assert.equal(skipped, 1);
});

test("an exported playlist reads back with the same songs", () => {
  const songs = [
    {
      artistName: "Boards of Canada",
      trackName: "Roygbiv",
      albumName: "Geogaddi",
      durationMs: 1e5,
    },
    { artistName: "Ali - Baba", trackName: "One - Two", albumName: null, durationMs: null },
    { artistName: "A & B", trackName: "Love &amp; Hate", albumName: null, durationMs: null },
    { artistName: "AC/DC", trackName: "#1 / Live\n", albumName: "../Back", durationMs: 61_400 },
  ];
  const { name, tracks, skipped } = parseM3u(
    buildM3u("Road\nTrip", [...songs, { artistName: "", trackName: "No artist" }]),
  );
  assert.equal(name, "Road Trip");
  assert.equal(skipped, 0);
  assert.deepEqual(
    tracks.map(({ path: _path, ...track }) => track),
    [
      songs[0],
      songs[1],
      songs[2],
      { artistName: "AC/DC", trackName: "#1 / Live", albumName: "../Back", durationMs: 61_000 },
    ],
  );
});
