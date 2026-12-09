import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";

import {
  attachDeezerTrackPreviews,
  deezerGetTrackPreview,
  deezerPreviewLinkFor,
  getDeezerPreviewLink,
  searchDeezerTracks,
  selectDeezerTrackPreview,
} from "../../backend/services/apiClients/deezer.ts";

test("Deezer preview matching requires the requested artist and track", () => {
  const preview = selectDeezerTrackPreview(
    [
      {
        id: 1,
        title: "Song",
        title_short: "Song",
        artist: { name: "Wrong Artist" },
        preview: "wrong.mp3",
      },
      {
        id: 2,
        title: "Song",
        title_short: "Song",
        artist: { name: "Artist" },
        preview: "right.mp3",
      },
    ],
    { artistName: "Artist", trackName: "Song" },
  );

  assert.equal(preview?.preview, "right.mp3");
});

test("Deezer previews match accented metadata against unaccented artist names", () => {
  const candidates = [
    {
      id: 1,
      title: "Fleur de saison (Gypsy Version)",
      title_short: "Fleur de saison",
      artist: { name: "Emilie Simon" },
      preview: "gypsy.mp3",
    },
    {
      id: 2,
      title: "Fleur De Saison",
      artist: { name: "Emilie Simon" },
      preview: "original.mp3",
    },
    {
      id: 3,
      title: "Desert (Version Francaise)",
      title_short: "Desert",
      artist: { name: "Emilie Simon" },
      preview: "french.mp3",
    },
    { id: 4, title: "Désert", artist: { name: "Emilie Simon" }, preview: "desert-fr.mp3" },
    { id: 5, title: "Desert", artist: { name: "Emilie Simon" }, preview: "desert.mp3" },
  ];
  const artistName = "Émilie Simon";

  assert.equal(
    selectDeezerTrackPreview(candidates, { artistName, trackName: "Fleur de saison" })?.id,
    2,
  );
  assert.equal(
    selectDeezerTrackPreview(candidates, { artistName, trackName: "Désert (version française)" })
      ?.id,
    3,
  );
  assert.equal(selectDeezerTrackPreview(candidates, { artistName, trackName: "Desert" })?.id, 5);
  assert.equal(selectDeezerTrackPreview(candidates, { artistName, trackName: "Désert" })?.id, 4);
  assert.equal(
    selectDeezerTrackPreview(candidates, {
      artistName,
      trackName: "Fleur de saison (Gypsy Version)",
    })?.id,
    1,
  );
  assert.equal(
    selectDeezerTrackPreview(candidates.slice(0, 1), { artistName, trackName: "Fleur de saison" })
      ?.id,
    1,
  );
});

test("Deezer preview matching accepts the main artist of a shared credit only", () => {
  const candidates = [{ id: 1, title: "Gravity", artist: { name: "John" }, preview: "john.mp3" }];

  assert.equal(
    selectDeezerTrackPreview(candidates, { artistName: "John feat. Mayer", trackName: "Gravity" })
      ?.preview,
    "john.mp3",
  );
  assert.equal(
    selectDeezerTrackPreview(candidates, { artistName: "John Mayer", trackName: "Gravity" }),
    null,
  );
});

test("Deezer preview matching prefers the full artist over the main artist of a credit", () => {
  const preview = selectDeezerTrackPreview(
    [
      { id: 1, title: "See You Again", artist: { name: "Tyler" }, preview: "tyler.mp3" },
      {
        id: 2,
        title: "See You Again",
        artist: { name: "Tyler, The Creator" },
        preview: "creator.mp3",
      },
    ],
    { artistName: "Tyler, The Creator", trackName: "See You Again" },
  );

  assert.equal(preview?.preview, "creator.mp3");
});

test("Deezer preview matching with a duration only accepts a copy of that length", () => {
  const copy = (id: number, duration: number | undefined, title = "More Is Enough") => ({
    id,
    title,
    duration,
    artist: { name: "Plan B" },
    preview: `${id}.mp3`,
  });
  const ask = (candidates: ReturnType<typeof copy>[], durationMs?: number) =>
    selectDeezerTrackPreview(candidates, {
      artistName: "Plan B",
      trackName: "More Is Enough",
      durationMs,
    })?.id ?? null;

  assert.equal(ask([copy(1, 180), copy(2, 242)], 242_000), 2);
  assert.equal(ask([copy(1, 180), copy(2, 245), copy(3, 243)], 242_000), 3);
  assert.equal(ask([copy(1, 232)], 242_000), 1);
  assert.equal(ask([copy(1, 231)], 242_000), null);
  assert.equal(ask([copy(1, 253)], 242_000), null);
  assert.equal(ask([copy(1, 180), copy(2, 200)], 242_000), null);
  assert.equal(ask([copy(1, undefined)], 242_000), null);
  assert.equal(ask([copy(1, 180), copy(2, 243, "More Is Enough (Radio Edit)")], 242_000), 2);
  assert.equal(ask([copy(1, 251), copy(2, 242, "More Is Enough (Remix)")], 242_000), 1);
  assert.equal(ask([copy(1, 180), copy(2, 242)]), 1);
  assert.equal(ask([copy(1, undefined)]), 1);
  assert.equal(ask([copy(1, 180)], 0), 1);
});

test("a Deezer preview search is shared across durations", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({
      data: [
        { id: 21, title: "Echo", duration: 180, artist: { name: "Twin" }, preview: "21.mp3" },
        { id: 22, title: "Echo", duration: 242, artist: { name: "Twin" }, preview: "22.mp3" },
      ],
    }),
  );
  const ask = (durationMs?: number) =>
    deezerGetTrackPreview({ artistName: "Twin", trackName: "Echo", durationMs });

  assert.equal((await ask(242_000))?.previewTrackId, "22");
  assert.equal((await ask(180_000))?.previewTrackId, "21");
  assert.equal(await ask(100_000), null);
  assert.equal((await ask(242_000))?.previewTrackId, "22");
  assert.equal((await ask())?.previewTrackId, "21");
  assert.equal(fetch.mock.calls.length, 1);
});

test("a delisted Deezer track previews a live copy of the same release", async () => {
  const track = (id: number, title: string, album: string, preview = "", isrc?: string) => ({
    id,
    title,
    isrc,
    preview,
    artist: { name: "Brand New" },
    album: { title: album },
  });
  const routes: Record<string, unknown> = {
    "/track/101": track(101, "Sic Transit Gloria", "Deja Entendu", "", "USRZR0300001"),
    "/track/isrc:USRZR0300001": track(501, "Sic Transit Gloria", "Deja Entendu", "live-501.mp3"),
    "/track/102": track(102, "The Shower Scene", "Your Favorite Weapon", "", "USRZR0389001"),
    "/track/isrc:USRZR0389001": track(102, "The Shower Scene", "Your Favorite Weapon"),
    "/track/103": track(103, "Jude Law", "Your Favorite Weapon"),
    "/track/104": { ...track(104, "Кукушка", "Чёрный альбом"), artist: { name: "Кино" } },
  };
  const searches: Record<string, unknown[]> = {
    "Brand New The Shower Scene": [
      track(502, "The Shower Scene (2000 Demo)", "Your Favorite Weapon (Deluxe)", "demo.mp3"),
      track(503, "The Shower Scene", "Your Favorite Weapon", "live-503.mp3", "USRZR1132601"),
    ],
    "Brand New Jude Law": [track(504, "Jude Law", "Live at Leeds", "live.mp3")],
    "Кино Кукушка": [
      { ...track(505, "Кукушка", "Звезда по имени Солнце", "other.mp3"), artist: { name: "Кино" } },
      { ...track(506, "Кукушка", "Чёрный альбом", "live-506.mp3"), artist: { name: "Кино" } },
    ],
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    const body =
      url.pathname === "/search"
        ? { data: searches[url.searchParams.get("q") ?? ""] ?? [] }
        : (routes[url.pathname] ?? { error: { code: 800 } });
    return Response.json(body);
  });

  assert.equal(await getDeezerPreviewLink("101"), "live-501.mp3");
  assert.equal(await getDeezerPreviewLink("102"), "live-503.mp3");
  assert.equal(await getDeezerPreviewLink("103"), null);
  assert.equal(await getDeezerPreviewLink("104"), "live-506.mp3");
});

test("Deezer searches ask for artist names untranslated", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
    const language = new Headers(init?.headers).get("accept-language");
    const name = language === "en" ? "Tove Lo" : "توفي لو";
    return Response.json({ data: [{ id: 1, title: "Blood In Your Eyes", artist: { name } }] });
  });

  const [track] = await searchDeezerTracks("tove lo blood in your eyes");
  assert.equal(track?.artist?.name, "Tove Lo");
});

test("a song's Deezer preview is searched for once", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({
      data: [{ id: 7, title: "Repeat", artist: { name: "Looper" }, preview: "7.mp3" }],
    }),
  );

  const first = await deezerGetTrackPreview({ artistName: "Looper", trackName: "Repeat" });
  const second = await deezerGetTrackPreview({ artistName: "looper ", trackName: "repeat" });

  assert.equal(first?.previewTrackId, "7");
  assert.deepEqual(second, first);
  assert.equal(fetch.mock.calls.length, 1);
});

test("Deezer previews match non-Latin titles and cross-script matched album tracks", () => {
  const direct = selectDeezerTrackPreview(
    [
      {
        id: 88,
        title: "テレフォン・ナンバー",
        artist: { name: "大橋純子" },
        duration: 241,
        preview: "tel.mp3",
      },
    ],
    { artistName: "大橋純子", trackName: "テレフォン・ナンバー", durationMs: 241_000 },
  );
  assert.equal(direct?.preview, "tel.mp3");

  const attached = attachDeezerTrackPreviews(
    [
      {
        id: "t1",
        title: "テレフォン・ナンバー",
        trackPosition: 4,
        mediumNumber: 1,
        durationMs: 241_000,
      },
      {
        id: "t2",
        title: "Unrelated English Song",
        trackPosition: 5,
        mediumNumber: 1,
        durationMs: 200_000,
      },
    ],
    [
      {
        id: "dz-4",
        mbid: "dz-4",
        title: "Telephone Number",
        trackName: "Telephone Number",
        trackNumber: 4,
        position: 4,
        mediumNumber: 1,
        length: 241_000,
        duration_ms: 241_000,
        rank: 1000,
        preview_url: "dz-4.mp3",
      },
      {
        id: "dz-5",
        mbid: "dz-5",
        title: "Different English Song",
        trackName: "Different English Song",
        trackNumber: 5,
        position: 5,
        mediumNumber: 1,
        length: 200_000,
        duration_ms: 200_000,
        rank: 500,
        preview_url: "dz-5.mp3",
      },
    ],
  );
  assert.equal(attached[0]?.preview_url, "dz-4.mp3");
  assert.equal(attached[1]?.preview_url, undefined);
});

test("deezerPreviewLinkFor falls back to cross-script album matching when title search misses", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/search") return Response.json({ data: [] });
    if (url.pathname === "/search/artist") {
      return Response.json({ data: [{ id: 500, name: "Junko Ohashi", nb_fan: 5000 }] });
    }
    if (url.pathname === "/artist/500/albums") {
      return Response.json({
        data: [
          {
            id: 600,
            title: "Tea For Tears",
            record_type: "album",
            release_date: "1981-05-25",
            fans: 1000,
          },
        ],
      });
    }
    if (url.pathname === "/album/600/tracks") {
      return Response.json({
        data: [
          {
            id: 700,
            title: "テレフォン・ナンバー",
            track_position: 5,
            disk_number: 1,
            duration: 244,
            preview: "https://cdn-preview.dzcdn.net/700.mp3",
          },
        ],
      });
    }
    if (url.pathname === "/track/700") {
      return Response.json({
        id: 700,
        title: "テレフォン・ナンバー",
        preview: "https://cdn-preview.dzcdn.net/700.mp3",
      });
    }
    return Response.json({ data: [] });
  });

  const link = await deezerPreviewLinkFor({
    artistName: "Guest Artist",
    trackName: "Telephone Number",
    durationMs: 244_000,
    albumTitle: "Tea For Tears",
    albumArtist: "Junko Ohashi",
    trackPosition: 5,
    mediumNumber: 1,
  });
  assert.equal(link, "https://cdn-preview.dzcdn.net/700.mp3");
});
