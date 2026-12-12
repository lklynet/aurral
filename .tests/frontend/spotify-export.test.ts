import assert from "node:assert/strict";
import zlib from "node:zlib";
import { test } from "vite-plus/test";
import { readImportedHistory } from "../../frontend/src/utils/spotifyExportFiles.ts";

const NOW = Date.UTC(2026, 9, 1);
const YEAR = 365 * 24 * 60 * 60 * 1000;

type ZipEntry = {
  name: string;
  data?: unknown;
  deflate?: boolean;
  method?: number;
  body?: Buffer;
};

function zipFile(name: string, entries: ZipEntry[]) {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const raw = entry.body ?? Buffer.from(JSON.stringify(entry.data ?? {}));
    const deflate = entry.deflate ?? false;
    const method = entry.method ?? (deflate ? 8 : 0);
    const body = entry.body ?? (deflate ? zlib.deflateRawSync(raw) : raw);
    const fileName = Buffer.from(entry.name);
    const header = (size: number) => {
      const buffer = Buffer.alloc(size);
      buffer.writeUInt16LE(method, size === 30 ? 8 : 10);
      buffer.writeUInt32LE(zlib.crc32(raw), size === 30 ? 14 : 16);
      buffer.writeUInt32LE(body.length, size === 30 ? 18 : 20);
      buffer.writeUInt32LE(raw.length, size === 30 ? 22 : 24);
      buffer.writeUInt16LE(fileName.length, size === 30 ? 26 : 28);
      return buffer;
    };
    const local = header(30);
    local.writeUInt32LE(0x04034b50, 0);
    const central = header(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt32LE(offset, 42);
    locals.push(local, fileName, body);
    centrals.push(central, fileName);
    offset += local.length + fileName.length + body.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return new File([new Uint8Array(Buffer.concat([...locals, ...centrals, end]))], name);
}

const stream = (artist: string | null, playedAt: number, ms = 180_000) => ({
  ts: new Date(playedAt).toISOString(),
  ms_played: ms,
  master_metadata_album_artist_name: artist,
  master_metadata_track_name: artist ? "Song" : null,
  episode_name: artist ? null : "Episode",
  ip_addr: "203.0.113.7",
});

test("a Spotify zip keeps real plays, liked tracks and follows, and drops skips and podcasts", async () => {
  const zip = zipFile("my_spotify_data.zip", [
    {
      name: "Spotify Extended Streaming History/Streaming_History_Audio_2025-2026_0.json",
      deflate: true,
      data: [
        stream("Alvvays", NOW - 2 * YEAR),
        stream("Alvvays", NOW - 2 * YEAR),
        stream("alvvays", NOW),
        stream("Skipped Band", NOW, 12_000),
        stream(null, NOW),
      ],
    },
    {
      name: "Spotify Account Data/StreamingHistory_music_0.json",
      deflate: true,
      data: [{ endTime: "2026-09-01 10:00", artistName: "Also In Extended", msPlayed: 200_000 }],
    },
    {
      name: "Spotify Account Data/YourLibrary.json",
      deflate: false,
      data: {
        tracks: [{ artist: "Slowdive", track: "Alison" }],
        artists: [{ name: "Alvvays" }, { name: "Beach House" }],
      },
    },
  ]);

  assert.deepEqual(await readImportedHistory([zip], NOW), [
    {
      name: "Alvvays",
      plays: 3,
      score: 5,
      likedTracks: 0,
      followed: true,
      firstPlayedAt: NOW - 2 * YEAR,
      lastPlayedAt: NOW,
    },
    {
      name: "Beach House",
      plays: 0,
      score: 3,
      likedTracks: 0,
      followed: true,
      firstPlayedAt: null,
      lastPlayedAt: null,
    },
    {
      name: "Slowdive",
      plays: 0,
      score: 1,
      likedTracks: 1,
      followed: false,
      firstPlayedAt: null,
      lastPlayedAt: null,
    },
  ]);
});

test("Takeout JSON imports only explicit YouTube Music Topic plays through the shared tally", async () => {
  const event = (
    name: string,
    time: number,
    titleUrl = "https://music.youtube.com/watch?v=synthetic",
  ) => ({
    header: "YouTube Music",
    title: "Watched Synthetic Song",
    titleUrl,
    time: new Date(time).toISOString(),
    products: ["YouTube"],
    subtitles: [{ name, url: "https://www.youtube.com/channel/synthetic" }],
  });
  const data = [
    event("Alvvays - Topic", NOW - 2 * YEAR, "https://www.youtube.com/watch?v=synthetic"),
    event("alvvays - Topic", NOW),
    {
      ...event("alvvays - Topic", NOW, "https://youtube.com/watch?v=synthetic"),
      time: "2026-10-01T02:00:00+02:00",
    },
    ...["2026-02-30T12:00:00Z", "2025-02-29T12:00:00Z", "2026-04-31T12:00:00Z"].map((time) => ({
      ...event("Calendar Rollover - Topic", NOW),
      time,
    })),
    { ...event("Ordinary Video - Topic", NOW), header: "YouTube" },
    { ...event("Missing Header - Topic", NOW), header: undefined },
    event("Unverified Channel", NOW),
    { ...event("Bad Date - Topic", NOW), time: "invalid" },
    { ...event("Missing Timestamp - Topic", NOW), time: "2026" },
    { ...event("Local Time - Topic", NOW), time: "2026-10-01T00:00:00" },
    event("Lookalike - Topic", NOW, "https://music.youtube.com.example.org/watch?v=synthetic"),
    event("Watch Lookalike - Topic", NOW, "https://www.youtube.com.example.org/watch?v=synthetic"),
    event("Search - Topic", NOW, "https://music.youtube.com/results?search_query=synthetic"),
    event("Watch Search - Topic", NOW, "https://www.youtube.com/results?search_query=synthetic"),
    event("Insecure - Topic", NOW, "http://www.youtube.com/watch?v=synthetic"),
    {
      ...event("Ambiguous - Topic", NOW),
      subtitles: [{ name: "One - Topic" }, { name: "Two - Topic" }],
    },
    null,
  ];
  const zip = zipFile("takeout.zip", [
    {
      name: "Takeout/YouTube and YouTube Music/history/watch-history.json",
      data,
      deflate: true,
    },
  ]);
  const expected = [
    {
      name: "Alvvays",
      plays: 3,
      score: 2.5,
      likedTracks: 0,
      followed: false,
      firstPlayedAt: NOW - 2 * YEAR,
      lastPlayedAt: NOW,
    },
  ];
  assert.deepEqual(await readImportedHistory([zip], NOW), expected);
  assert.deepEqual(await readImportedHistory([zip, zip], NOW), expected);
  const spotify = new File(
    [JSON.stringify([stream("Alvvays", NOW)])],
    "Streaming_History_Audio_2026_0.json",
  );
  assert.deepEqual(await readImportedHistory([zip, spotify], NOW), [
    { ...expected[0], plays: 4, score: 3.5 },
  ]);
  assert.deepEqual(
    await readImportedHistory([new File(["<html>history</html>"], "watch-history.html")], NOW),
    [],
  );
  assert.deepEqual(await readImportedHistory([new File(["{}"], "watch-history.json")], NOW), []);
  await assert.rejects(
    readImportedHistory([new File(['{"private-title": broken'], "watch-history.json")], NOW),
    { message: "Couldn't read that export. Takeout exports need to be JSON." },
  );
  await assert.rejects(readImportedHistory([new File(["not a zip"], "takeout.zip")], NOW));
  const stored = zipFile("stored-takeout.zip", [
    { name: "watch-history.json", data, deflate: false },
  ]);
  assert.deepEqual(await readImportedHistory([stored], NOW), expected);
  const localized = zipFile("localized-takeout.zip", [
    {
      name: "Takeout/YouTube y YouTube Music/historial de videos/historial de reproducciones.json",
      data,
      deflate: true,
    },
  ]);
  assert.deepEqual(await readImportedHistory([localized], NOW), expected);
  assert.deepEqual(
    await readImportedHistory(
      [new File([JSON.stringify(data)], "historial de reproducciones.json")],
      NOW,
    ),
    expected,
  );
  const kidsFirst = zipFile("kids-first-takeout.zip", [
    {
      name: "Takeout/YouTube y YouTube\u00A0Music/kids/Perfil/historial de reproducciones.json",
      data: data.map((row) => ({ ...row, header: "YouTube Kids" })),
      deflate: true,
    },
    {
      name: "Takeout/YouTube y YouTube\u00A0Music/historial de videos/historial de reproducciones.json",
      data,
      deflate: true,
    },
  ]);
  assert.deepEqual(await readImportedHistory([kidsFirst], NOW), expected);
  const bothNames = zipFile("both-history-names.zip", [
    {
      name: "Takeout/YouTube y YouTube\u00A0Music/historial de videos/historial de reproducciones.json",
      data,
      deflate: true,
    },
    {
      name: "Takeout/YouTube and YouTube Music/history/watch-history.json",
      data,
      deflate: true,
    },
  ]);
  assert.deepEqual(await readImportedHistory([bothNames], NOW), expected);
  const unsupported = zipFile("unsupported-json.zip", [
    {
      name: "Takeout/Other/settings.json",
      data: {},
      method: 12,
      body: Buffer.from([1, 2, 3]),
    },
    {
      name: "Takeout/YouTube y YouTube Music/historial de videos/historial de reproducciones.json",
      data,
      deflate: true,
    },
  ]);
  assert.deepEqual(await readImportedHistory([unsupported], NOW), expected);
  await assert.rejects(
    readImportedHistory(
      [
        zipFile("unsupported-history.zip", [
          {
            name: "watch-history.json",
            data: {},
            method: 12,
            body: Buffer.from([1, 2, 3]),
          },
        ]),
      ],
      NOW,
    ),
    /Can't read watch-history\.json from this zip\./,
  );
  assert.deepEqual(
    await readImportedHistory(
      [
        zipFile("corrupt-json.zip", [
          { name: "Takeout/Other/big.json", method: 8, body: Buffer.from([0, 1, 2, 3]) },
        ]),
      ],
      NOW,
    ),
    [],
  );
  for (const time of ["2024-02-29T23:00:00-02:00", "2024-03-01T00:30:00+02:00"]) {
    const leapDay = new File(
      [JSON.stringify([{ ...event("Leap Day - Topic", NOW), time }])],
      "watch-history.json",
    );
    const [artist] = await readImportedHistory([leapDay], NOW);
    assert.equal(artist?.plays, 1);
    assert.equal(artist?.firstPlayedAt, Date.parse(time));
    assert.equal(artist?.lastPlayedAt, Date.parse(time));
  }
  assert.deepEqual(
    await readImportedHistory([new File([JSON.stringify(data)], "watch-history.json")], NOW),
    expected,
  );
});

test("account history files rank what someone plays now above what they played years ago", async () => {
  const play = (artistName: string, playedAt: number) => ({
    endTime: new Date(playedAt).toISOString().slice(0, 16).replace("T", " "),
    artistName,
    trackName: "Song",
    msPlayed: 200_000,
  });
  const history = new File(
    [
      JSON.stringify([
        ...Array.from({ length: 3 }, () => play("Old Favorite", NOW - 4 * YEAR)),
        play("New Favorite", NOW),
      ]),
    ],
    "StreamingHistory_music_0.json",
  );

  const artists = await readImportedHistory([history, new File(["{}"], "notes.json")], NOW);
  assert.deepEqual(
    artists.map(({ name, plays }) => [name, plays]),
    [
      ["New Favorite", 1],
      ["Old Favorite", 3],
    ],
  );
});
