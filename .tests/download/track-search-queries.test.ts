import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { buildDeemixSearchQueries } from "../../backend/services/downloadJobs/deemixSearch.ts";
import {
  bypassBannedArtistTerm,
  buildAlbumSearchTiers,
  buildTrackSearchTiers,
  collectBypassQueries,
  selectRankedMatchAttempts,
  shouldTryBypassQuery,
  stripReleaseTypeSuffix,
  stripVersionSuffix,
} from "../../backend/services/downloadJobs/trackSearchQueries.ts";
import { isSameCoreAlbum } from "../../backend/services/downloadJobs/deemixSearch.ts";

test("bypassBannedArtistTerm replaces the first character of each artist word", () => {
  assert.equal(bypassBannedArtistTerm("Franz Ferdinand"), "*ranz *erdinand");
  assert.equal(bypassBannedArtistTerm("*ranz *erdinand"), "*ranz *erdinand");
  assert.equal(bypassBannedArtistTerm("A"), "A");
  assert.equal(bypassBannedArtistTerm(""), "");
});

test("stripReleaseTypeSuffix removes terminal release metadata only", () => {
  assert.equal(stripReleaseTypeSuffix("Object Permanence - Single"), "Object Permanence");
  assert.equal(stripReleaseTypeSuffix("Some Release (EP)"), "Some Release");
  assert.equal(stripReleaseTypeSuffix("Single"), "Single");
  assert.equal(stripReleaseTypeSuffix("Single Mothers"), "Single Mothers");
});

test("stripVersionSuffix removes trailing version descriptors only", () => {
  assert.equal(stripVersionSuffix("Never Again - Single Mix"), "Never Again");
  assert.equal(stripVersionSuffix("Look at me now - Radio Edit"), "Look at me now");
  assert.equal(stripVersionSuffix("Flying Free - Original Mix"), "Flying Free");
  assert.equal(stripVersionSuffix("Back in Black - Live"), "Back in Black");
  assert.equal(stripVersionSuffix("Highway - Star City"), "Highway - Star City");
  assert.equal(stripVersionSuffix("Teardrop"), "Teardrop");
});

test("buildTrackSearchTiers starts with the artist and album and keeps the wildcard fallback", () => {
  const queries = buildTrackSearchTiers({
    artistName: "Massive Attack",
    trackName: "Teardrop",
    albumName: "Mezzanine",
    releaseYear: "1998",
    artistAliases: ["Massive Attk"],
  }).flatMap((tier) => tier.queries);

  assert.equal(queries[0], "Massive Attack Mezzanine");
  assert.ok(queries.includes("*assive *ttack Mezzanine"));
  assert.ok(queries.includes("Mezzanine Teardrop"));
});

test("a wildcard artist query only runs while the plain queries found nothing", () => {
  const bypass = new Set(
    collectBypassQueries(
      buildTrackSearchTiers({
        artistName: "Massive Attack",
        trackName: "Teardrop",
        albumName: "Mezzanine",
        releaseYear: "1998",
        artistAliases: [],
      }),
    ),
  );

  assert.deepEqual([...bypass].sort(), ["*assive *ttack Mezzanine", "*assive *ttack Teardrop"]);
  assert.equal(shouldTryBypassQuery("Massive Attack Mezzanine", bypass, 1200), true);
  assert.equal(shouldTryBypassQuery("*assive *ttack Mezzanine", bypass, 0), true);
  assert.equal(shouldTryBypassQuery("*assive *ttack Mezzanine", bypass, 1200), false);
});

test("buildTrackSearchTiers searches the album title alone only after every artist query", () => {
  const queries = buildTrackSearchTiers({
    artistName: "Rihanna",
    trackName: "Umbrella",
    albumName: "Good Girl Gone Bad",
    releaseYear: "2007",
  }).flatMap((tier) => tier.queries);

  assert.equal(queries.at(-1), "Good Girl Gone Bad");
  assert.ok(queries.indexOf("Rihanna Good Girl Gone Bad") < queries.indexOf("Rihanna Umbrella"));
  assert.ok(queries.indexOf("Rihanna Umbrella") < queries.indexOf("*ihanna Good Girl Gone Bad"));
  assert.ok(queries.indexOf("Good Girl Gone Bad Umbrella") < queries.indexOf("Good Girl Gone Bad"));
});

test("buildTrackSearchTiers adds album-only search without an artist and skips blank albums", () => {
  const withoutArtist = buildTrackSearchTiers({
    artistName: "",
    trackName: "Umbrella",
    albumName: "Good Girl Gone Bad",
    releaseYear: "2007",
  });
  const withoutAlbum = buildTrackSearchTiers({
    artistName: "Rihanna",
    trackName: "Umbrella",
    albumName: "  ",
    releaseYear: "2007",
  });

  assert.deepEqual(withoutArtist.find((tier) => tier.name === "album_only")?.queries, [
    "Good Girl Gone Bad",
  ]);
  assert.equal(
    withoutAlbum.some((tier) => tier.name === "album_only"),
    false,
  );
});

test("buildTrackSearchTiers tries the artist and title right after the artist and album", () => {
  const tiers = buildTrackSearchTiers({
    artistName: "Massive Attack",
    trackName: "Teardrop",
    albumName: "Mezzanine",
    releaseYear: "1998",
    artistAliases: [],
  });

  assert.equal(tiers[0]?.name, "base_album");
  assert.equal(tiers[1]?.name, "primary_track");
  assert.ok(tiers[1].queries.includes("Massive Attack Teardrop"));
});

test("buildTrackSearchTiers also asks for the title without its version suffix", () => {
  const queries = buildTrackSearchTiers({
    artistName: "Milk Inc.",
    trackName: "Never Again - Single Mix",
    albumName: "The Best Of",
    releaseYear: "2007",
    artistAliases: [],
  }).flatMap((tier) => tier.queries);

  assert.ok(queries.includes("Milk Inc Never Again Single Mix"));
  assert.ok(queries.includes("Milk Inc Never Again"));
});

test("buildTrackSearchTiers asks each query once", () => {
  const queries = buildTrackSearchTiers({
    artistName: "Massive Attack",
    trackName: "Teardrop",
    albumName: "",
    releaseYear: "",
    artistAliases: [],
  }).flatMap((tier) => tier.queries);

  assert.ok(queries.includes("Massive Attack Teardrop"));
  assert.equal(new Set(queries.map((query: string) => query.toLowerCase())).size, queries.length);
});

test("Soulseek queries skip titles made only of single letters", () => {
  const track = { artistName: "Ambassadors", trackName: "Y.O.T.H", albumName: "Y.O.T.H" };

  assert.deepEqual(
    buildTrackSearchTiers(track).flatMap((tier) => tier.queries),
    ["Ambassadors Y O T H", "*mbassadors Y O T H"],
  );
  assert.deepEqual(
    buildAlbumSearchTiers(track).flatMap((tier) => tier.queries),
    ["Ambassadors Y O T H", "*mbassadors Y O T H"],
  );
  assert.deepEqual(
    buildTrackSearchTiers({ artistName: "A", trackName: "İ", albumName: "İ.İ" }).flatMap(
      (tier) => tier.queries,
    ),
    [],
  );
});

test("selectRankedMatchAttempts spreads early attempts across users before reusing one", () => {
  const selected = selectRankedMatchAttempts(
    [
      { score: 100, raw: { user: "queuedUser", file: "A\\Album\\01 - Song.flac" } },
      { score: 99, raw: { user: "queuedUser", file: "A\\Album\\01 - Song.mp3" } },
      { score: 98, raw: { user: "altUser", file: "B\\Album\\01 - Song.flac" } },
      { score: 97, raw: { user: "thirdUser", file: "C\\Album\\01 - Song.flac" } },
    ],
    3,
  );

  assert.deepEqual(
    selected.map((entry) => entry.raw.user),
    ["queuedUser", "altUser", "thirdUser"],
  );
});

test("an album grab searches for the album and never for a track title", () => {
  const queries = buildAlbumSearchTiers({
    artistName: "Radiohead",
    trackName: "Paranoid Android",
    albumName: "OK Computer",
    releaseYear: "1997",
  }).flatMap((tier) => tier.queries);
  assert.ok(queries.length > 0);
  assert.ok(queries.every((query) => query.includes("OK Computer")));
  assert.ok(queries.every((query) => !query.includes("Paranoid Android")));
});

test("Volume and Vol. name the same album, and another number does not", () => {
  assert.equal(isSameCoreAlbum("Lowlands, Vol. 2 (Deluxe Edition)", "Lowlands, Volume 2"), true);
  assert.equal(isSameCoreAlbum("Lowlands, Vol. 1", "Lowlands, Volume 2"), false);
});

test("an album titled only in symbols or emoji is the same album only by those symbols", () => {
  for (const title of ["+", "=", "×", "÷", "−", "👋"]) {
    assert.equal(isSameCoreAlbum(title, title), true, title);
  }
  assert.equal(isSameCoreAlbum("+ (Deluxe Edition)", "+"), true);
  assert.equal(isSameCoreAlbum("+", "="), false);
  assert.equal(isSameCoreAlbum("÷", "Divide"), false);
  assert.equal(isSameCoreAlbum("", ""), false);
  assert.equal(isSameCoreAlbum("Play", "play"), true);
});

const allQueries = (tiers: { queries: string[]; name: string; tier: number }[]) =>
  tiers.flatMap((tier) => tier.queries);

test("Soulseek queries split words at punctuation and leave out Various Artists", () => {
  const soundtrack = allQueries(
    buildAlbumSearchTiers({
      artistName: "Various Artists",
      albumName: "Guardians of the Galaxy: Awesome Mix, Vol. 1: Original Motion Picture Soundtrack",
      releaseYear: "2014",
    }),
  );
  assert.ok(soundtrack.includes("Guardians of the Galaxy Awesome Mix Vol 1"));
  assert.ok(soundtrack.every((query) => !/[:.,]/.test(query) && !/various/i.test(query)));

  const pepper = allQueries(
    buildAlbumSearchTiers({
      artistName: "The Beatles",
      albumName: "Sgt. Pepper's Lonely Hearts Club Band",
    }),
  );
  assert.equal(pepper[0], "The Beatles Sgt Pepper s Lonely Hearts Club Band");
});

test("Soulseek album queries try the year first for self-titled and short titles", () => {
  const weezer = allQueries(
    buildAlbumSearchTiers({ artistName: "Weezer", albumName: "Weezer", releaseYear: "1994" }),
  );
  assert.equal(weezer[0], "Weezer 1994");
  assert.equal(weezer.at(-1), "Weezer");
  assert.ok(weezer.every((query) => !/weezer weezer/i.test(query)));

  const adele = allQueries(
    buildAlbumSearchTiers({ artistName: "Adele", albumName: "21", releaseYear: "2011" }),
  );
  assert.deepEqual(adele.slice(0, 2), ["Adele 21 2011", "Adele 21"]);
  assert.ok(adele.includes("*dele 21"));
  assert.ok(!adele.includes("21"));
});

test("Soulseek album queries fall back to the artist alias and the other volume spelling", () => {
  const queries = allQueries(
    buildAlbumSearchTiers({
      artistName: "Daft Punk",
      albumName: "Homework Vol. 2",
      artistAliases: ["Thomas & Guy-Man"],
    }),
  );
  assert.ok(queries.includes("Daft Punk Homework Volume II"));
  assert.ok(queries.includes("Thomas Guy Man Homework Vol 2"));
});

test("a compilation track searches with its own artist, never Various Artists", () => {
  const queries = allQueries(
    buildTrackSearchTiers({
      artistName: "Various Artists",
      artistAliases: ["Blue Swede"],
      albumName: "Guardians of the Galaxy: Awesome Mix, Vol. 1",
      trackName: "Hooked on a Feeling",
    }),
  );
  assert.equal(queries[0], "Blue Swede Hooked on a Feeling");
  assert.ok(queries.every((query) => !/various/i.test(query)));

  const track = { artistName: "Various Artists", trackName: "Hooked on a Feeling" };
  for (const [aliases, deezer] of [
    [["Blue Swede"], 'artist:"Blue Swede" track:"Hooked on a Feeling"'],
    [[], "Hooked on a Feeling"],
  ] as const)
    assert.equal(buildDeemixSearchQueries({ ...track, artistAliases: [...aliases] })[0], deezer);
});

test("deemix search queries fall back to artist aliases and title-only for non-Latin artists (#2426)", () => {
  const queries = buildDeemixSearchQueries({
    artistName: "Grazhdanskaya Oborona",
    artistAliases: ["Гражданская Оборона", "Various Artists"],
    trackName: "Дембельская",
  });
  assert.deepEqual(queries, [
    'artist:"Grazhdanskaya Oborona" track:"Дембельская"',
    "Grazhdanskaya Oborona Дембельская",
    'artist:"Гражданская Оборона" track:"Дембельская"',
    'track:"Дембельская"',
  ]);
});
