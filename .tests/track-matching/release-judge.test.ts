import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { judgeRelease, releaseHolds } from "../../backend/services/trackMatching/releaseJudge.ts";
import { parseListingTitle } from "../../backend/services/trackMatching/nativeMatcher.ts";
import { OTHER_VERSION_LABELS } from "./version-labels.ts";
import { requireFixture } from "../playlists/fixtures.ts";

const RECORDING = "352f7829-a238-4b00-8cc1-2b0c2613c756";
const OTHER_RECORDING = "e0996a37-c13d-44c3-8060-74939d43fa37";

type Manifest = Parameters<typeof judgeRelease>[0] & {
  releaseMbid: string;
  releaseGroupMbid: string;
  compilation: boolean;
};
type Listing = NonNullable<Parameters<typeof judgeRelease>[1]>;
type ListingFile = NonNullable<Listing["files"]>[number];

function release(
  titles: string[],
  {
    title = "Album",
    artist = "The Band",
    discs = null,
    ...rest
  }: Partial<Omit<Manifest, "tracks">> & {
    artist?: string;
    discs?: [number, number][] | null;
  } = {},
): Omit<Manifest, "tracks"> & {
  tracks: (Manifest["tracks"][number] & { durationMs: number; trackNumber: number })[];
} {
  return {
    releaseMbid: "8f6bd1e4-fbe1-4f50-aa9b-94c450ec0f11",
    releaseGroupMbid: "1e0eee38-a9f6-49bf-84d0-45d0b2a5a4d1",
    title,
    artistNames: [artist],
    compilation: false,
    secondaryTypes: [],
    tracks: titles.map((name, index) => ({
      title: name,
      artists: [artist],
      artistAliases: [],
      durationMs: 180000 + index * 10000,
      trackNumber: discs ? requireFixture(discs[index])[1] : index + 1,
      discNumber: discs ? requireFixture(discs[index])[0] : 1,
      recordingMbid: null,
      recordingMbidAliases: [],
      pressingDurationsMs: [],
    })),
    ...rest,
  };
}

const pad = (number: number | null) => String(number).padStart(2, "0");

function fileFor(
  manifest: Manifest,
  index: number,
  overrides: Partial<ListingFile> = {},
): ListingFile {
  const track = requireFixture(manifest.tracks[index]);
  return {
    title: track.title,
    artists: [],
    durationMs: track.durationMs,
    trackNumber: track.trackNumber,
    discNumber: null,
    recordingMbid: null,
    path: `${manifest.artistNames[0]}/${manifest.title}/${pad(track.trackNumber)} ${track.title}.flac`,
    ...overrides,
  };
}

function listing(
  manifest: Manifest,
  files: ListingFile[] = manifest.tracks.map((_, index) => fileFor(manifest, index)),
  labels: Omit<Listing, "files"> = {},
) {
  return { artistLabel: manifest.artistNames[0], albumLabel: manifest.title, files, ...labels };
}

const album = release(["First Song", "Second Song", "Third Song", "Fourth Song"]);

test("a complete listing pairs every track with its own file in any file order", () => {
  const files = [3, 1, 0, 2].map((index) => fileFor(album, index));
  const verdict = judgeRelease(album, listing(album, files));
  assert.equal(verdict.kind, "exact");
  assert.deepEqual(verdict.fileForTrack, [2, 1, 3, 0]);
  assert.deepEqual(verdict.copiesForTrack, [[2], [1], [3], [0]]);
  assert.equal(releaseHolds(album, listing(album, files), 3), true);

  const orders = (rest: number[]): number[][] =>
    rest.length
      ? rest.flatMap((first) =>
          orders(rest.filter((index) => index !== first)).map((order) => [first, ...order]),
        )
      : [[]];
  for (const order of orders([0, 1, 2, 3])) {
    const unnumbered = order.map((index) => fileFor(album, index, { trackNumber: null }));
    assert.deepEqual(
      judgeRelease(album, listing(album, unnumbered)).fileForTrack,
      [0, 1, 2, 3].map((index) => order.indexOf(index)),
      order.join(),
    );
  }
  const emoji = release(["👋", "🌈", "Song"]);
  const reversed = [2, 1, 0].map((index) => fileFor(emoji, index, { trackNumber: null }));
  assert.deepEqual(judgeRelease(emoji, listing(emoji, reversed)).fileForTrack, [2, 1, 0]);
});

test("repeated titles pair by place, then by the closest lengths", () => {
  const interludes = release(["Interlude", "Interlude"]);
  requireFixture(interludes.tracks[1]).durationMs = requireFixture(interludes.tracks[0]).durationMs;
  const atPlaces = (...places: number[]) =>
    places.map((trackNumber) => fileFor(interludes, 0, { trackNumber }));
  assert.deepEqual(
    judgeRelease(interludes, listing(interludes, atPlaces(2, 1))).fileForTrack,
    [1, 0],
  );
  const doubled = judgeRelease(interludes, listing(interludes, atPlaces(2, 2)));
  assert.deepEqual(doubled.missing, [0]);
  assert.deepEqual(
    doubled.copiesForTrack.map((copies) => copies.toSorted()),
    [[], [0, 1]],
  );

  const timed = release(["Interlude", "Interlude"]);
  requireFixture(timed.tracks[0]).durationMs = 100000;
  requireFixture(timed.tracks[1]).durationMs = 101000;
  const unplaced = [100000, 102000].map((durationMs) =>
    fileFor(timed, 0, { durationMs, trackNumber: null }),
  );
  assert.deepEqual(judgeRelease(timed, listing(timed, unplaced)).fileForTrack, [0, 1]);
});

test("a distinct bonus song is left out of a release that holds every track", () => {
  for (const bonus of [
    {
      title: "Bonus Song",
      durationMs: 222000,
      trackNumber: 5,
      path: "The Band/Album/05 Bonus Song.mp3",
      bitrate: 96,
    },
    {
      title: "Hidden Track",
      durationMs: 95000,
      trackNumber: null,
      path: "The Band/Album/Hidden Track.flac",
    },
  ]) {
    const offered = listing(album, [
      ...album.tracks.map((_, index) => fileFor(album, index)),
      { artists: [], ...bonus },
    ]);
    const verdict = judgeRelease(album, offered);
    assert.equal(verdict.kind, "exact", bonus.title);
    assert.deepEqual(verdict.copiesForTrack, [[0], [1], [2], [3]]);
    assert.equal(releaseHolds(album, offered, 0), true);
  }
});

test("a missing unrequested track rejects the release but the listing still holds the wanted track", () => {
  const offered = listing(
    album,
    [0, 1, 3].map((index) => fileFor(album, index)),
  );
  const verdict = judgeRelease(album, offered);
  assert.equal(verdict.kind, "rejected");
  assert.equal(verdict.reason, "missing-tracks");
  assert.deepEqual(verdict.missing, [2]);
  assert.deepEqual(verdict.fileForTrack, [0, 1, null, 2]);
  assert.equal(releaseHolds(album, offered, 0), true);
  assert.equal(releaseHolds(album, offered, 2), false);
});

test("another encoding of every track is a copy, not an extra", () => {
  const files = album.tracks.flatMap((track, index) => [
    fileFor(album, index),
    fileFor(album, index, {
      durationMs: track.durationMs + 400,
      path: `The Band/Album/${pad(index + 1)} ${track.title}.mp3`,
    }),
  ]);
  const verdict = judgeRelease(album, listing(album, files));
  assert.equal(verdict.kind, "exact");
  assert.deepEqual(
    verdict.copiesForTrack.map((copies) => copies.toSorted()),
    [
      [0, 1],
      [2, 3],
      [4, 5],
      [6, 7],
    ],
  );
});

test("a copy whose length misses the window beside its verified copy is not an extra song", () => {
  const mp3 = (index: number, shift: number) =>
    fileFor(album, index, {
      durationMs: requireFixture(album.tracks[index]).durationMs + shift,
      path: `The Band/Album/${pad(index + 1)} ${requireFixture(album.tracks[index]).title}.mp3`,
    });
  const flacs = album.tracks.map((_, index) => fileFor(album, index));
  const withFlac = listing(album, [...flacs, mp3(3, 4000)]);
  const verdict = judgeRelease(album, withFlac);
  assert.equal(verdict.kind, "exact");
  assert.deepEqual(verdict.copiesForTrack, [[0], [1], [2], [3]]);
  assert.equal(releaseHolds(album, withFlac, 0), true);

  const withoutFlac = listing(album, [...flacs.slice(0, 3), mp3(3, 4000)]);
  assert.equal(judgeRelease(album, withoutFlac).reason, "missing-tracks");
  assert.equal(releaseHolds(album, withoutFlac, 0), true);
  assert.equal(releaseHolds(album, withoutFlac, 3), false);
  const withBonus = listing(album, [
    ...withoutFlac.files,
    {
      title: "Bonus Song",
      artists: [],
      durationMs: 222000,
      trackNumber: 5,
      path: "The Band/Album/05 Bonus Song.flac",
    },
  ]);
  assert.equal(judgeRelease(album, withBonus).reason, "missing-tracks");
  assert.equal(releaseHolds(album, withBonus, 0), true);
  assert.equal(releaseHolds(album, withBonus, 3), false);
});

test("a second file is a copy only when it is the same song at a compatible place and length", () => {
  const parts = release(["Part 1", "Part 2", "Closer"]);
  const complete = parts.tracks.map((_, index) => fileFor(parts, index));
  for (const [name, extra] of [
    ["live copy", fileFor(parts, 0, { title: "Part 1 (Live)", trackNumber: null })],
    [
      "copy eleven seconds longer",
      fileFor(parts, 0, {
        durationMs: requireFixture(parts.tracks[0]).durationMs + 11000,
        trackNumber: null,
      }),
    ],
    ["copy at another place", fileFor(parts, 0, { trackNumber: 3 })],
    ["similar title", fileFor(parts, 0, { title: "Part 3", trackNumber: null })],
  ] satisfies [unknown, unknown][]) {
    const verdict = judgeRelease(parts, listing(parts, [...complete, extra]));
    assert.equal(verdict.kind, "exact", name);
    assert.deepEqual(verdict.copiesForTrack, [[0], [1], [2]], name);
  }
});

test("files or a label naming another artist reject the release despite matching titles and lengths", () => {
  const tagged = album.tracks.map((_, index) =>
    fileFor(album, index, { artists: ["Other Artist"] }),
  );
  const byTags = judgeRelease(album, listing(album, tagged, { artistLabel: null }));
  assert.equal(byTags.kind, "rejected");
  assert.deepEqual(byTags.missing, [0, 1, 2, 3]);
  const byLabel = judgeRelease(album, listing(album, undefined, { artistLabel: "Other Artist" }));
  assert.equal(byLabel.kind, "rejected");
  assert.equal(byLabel.reason, "artist-conflict");
});

test("Various Artists labels and artists or albums named with version words are not conflicts", () => {
  const compilation = {
    ...release(["Hooked on a Feeling", "Go All the Way"], {
      title: "Awesome Mix Vol. 1",
      artist: "Various Artists",
    }),
    compilation: true,
  };
  requireFixture(compilation.tracks[0]).artists = ["Blue Swede"];
  requireFixture(compilation.tracks[1]).artists = ["Raspberries"];
  const credited = compilation.tracks.map((track, index) =>
    fileFor(compilation, index, { artists: track.artists }),
  );
  assert.equal(
    judgeRelease(compilation, listing(compilation, credited, { artistLabel: "Various Artists" }))
      .kind,
    "exact",
  );
  assert.equal(judgeRelease(album, listing(album, undefined, { artistLabel: "VA" })).kind, "exact");

  const hole = release(["Violet", "Miss World"], { title: "Live Through This", artist: "Hole" });
  assert.equal(judgeRelease(hole, listing(hole)).kind, "exact");

  const utada = release(["Automatic", "Movin' on Without You"], {
    title: "First Love",
    artist: "宇多田ヒカル",
  });
  assert.equal(
    judgeRelease(utada, listing(utada, undefined, { artistLabel: "Utada Hikaru" })).kind,
    "exact",
  );
  assert.equal(
    judgeRelease(album, listing(album, undefined, { albumLabel: "アルバム" })).kind,
    "exact",
  );
});

test("a multi-disc listing pairs each track with its own disc", () => {
  const twoDiscs = release(["Intro", "Song A", "Intro", "Song B"], {
    discs: [
      [1, 1],
      [1, 2],
      [2, 1],
      [2, 2],
    ],
  });
  requireFixture(twoDiscs.tracks[2]).durationMs = requireFixture(twoDiscs.tracks[0]).durationMs;
  const discFile = (index: number, disc: number) => {
    const track = requireFixture(twoDiscs.tracks[index]);
    const path = `The Band/Album/CD${disc}/${pad(track.trackNumber)} ${track.title}.flac`;
    return {
      ...parseListingTitle(path),
      artists: [],
      durationMs: track.durationMs,
      recordingMbid: null,
      path,
    };
  };
  const folders = [discFile(2, 2), discFile(3, 2), discFile(0, 1), discFile(1, 1)];
  const verdict = judgeRelease(twoDiscs, listing(twoDiscs, folders));
  assert.equal(verdict.kind, "exact");
  assert.deepEqual(verdict.fileForTrack, [2, 3, 0, 1]);

  const runningNumbers = twoDiscs.tracks.map((_, index) =>
    fileFor(twoDiscs, index, { trackNumber: index + 1 }),
  );
  assert.equal(judgeRelease(twoDiscs, listing(twoDiscs, runningNumbers)).kind, "exact");

  const wrongDisc = [discFile(0, 1), discFile(1, 2), discFile(2, 2), discFile(3, 2)];
  const rejected = judgeRelease(twoDiscs, listing(twoDiscs, wrongDisc));
  assert.equal(rejected.kind, "rejected");
  assert.deepEqual(rejected.missing, [1]);
});

test("a file at a known wrong place does not fill the track", () => {
  const files = album.tracks.map((_, index) => fileFor(album, index));
  files[0] = { ...files[0], trackNumber: 2 };
  files[1] = { ...files[1], trackNumber: 1 };
  const verdict = judgeRelease(album, listing(album, files));
  assert.equal(verdict.kind, "rejected");
  assert.deepEqual(verdict.missing, [0, 1]);
});

test("without a length a file needs its exact title at its place", () => {
  const untimed = (overrides: (index: number) => Partial<ListingFile>) =>
    album.tracks.map((_, index) =>
      fileFor(album, index, { durationMs: null, ...overrides(index) }),
    );
  assert.equal(
    judgeRelease(
      album,
      listing(
        album,
        untimed(() => ({})),
      ),
    ).kind,
    "exact",
  );
  const misspelled = untimed((index) => (index === 0 ? { title: "Frist Song" } : {}));
  assert.deepEqual(judgeRelease(album, listing(album, misspelled)).missing, [0]);
  const unnumbered = untimed((index) => (index === 0 ? { trackNumber: null } : {}));
  assert.deepEqual(judgeRelease(album, listing(album, unnumbered)).missing, [0]);
});

test("a numbered file without a title fits only beside the release's artist with its length", () => {
  const numbered = (shift: number = 0) =>
    album.tracks.map((track, index) => ({
      ...parseListingTitle(`${pad(index + 1)}.flac`),
      artists: [],
      durationMs: track.durationMs + (index === 0 ? shift : 0),
      recordingMbid: null,
      path: `The Band/Album/${pad(index + 1)}.flac`,
    }));
  assert.equal(judgeRelease(album, listing(album, numbered())).kind, "exact");
  assert.equal(
    judgeRelease(album, listing(album, numbered(), { artistLabel: null })).kind,
    "rejected",
  );
  assert.deepEqual(judgeRelease(album, listing(album, numbered(3000))).missing, [0]);
});

test("a recording ID names its track, tells repeated recordings apart by place, and rejects another recording", () => {
  const repeated = release(["Theme", "Middle", "Other", "Theme"]);
  requireFixture(repeated.tracks[0]).recordingMbid = RECORDING;
  requireFixture(repeated.tracks[3]).recordingMbid = RECORDING;
  const files = [3, 1, 2, 0].map((index) =>
    fileFor(repeated, index, {
      title: index === 0 || index === 3 ? "Track" : requireFixture(repeated.tracks[index]).title,
      recordingMbid: index === 0 || index === 3 ? RECORDING : null,
      durationMs:
        index === 0 || index === 3 ? null : requireFixture(repeated.tracks[index]).durationMs,
    }),
  );
  const verdict = judgeRelease(repeated, listing(repeated, files));
  assert.equal(verdict.kind, "exact");
  assert.deepEqual(verdict.fileForTrack, [3, 1, 2, 0]);

  const named = release(["First Song", "Second Song"]);
  requireFixture(named.tracks[0]).recordingMbid = RECORDING;
  const wrong = named.tracks.map((_, index) =>
    fileFor(named, index, { recordingMbid: index === 0 ? OTHER_RECORDING : null }),
  );
  assert.deepEqual(judgeRelease(named, listing(named, wrong)).missing, [0]);
});

test("a known length must agree within the selection window", () => {
  const shifted = (gap: number) =>
    album.tracks.map((track, index) =>
      fileFor(album, index, { durationMs: track.durationMs + (index === 1 ? gap : 0) }),
    );
  assert.equal(judgeRelease(album, listing(album, shifted(1900))).kind, "exact");
  assert.deepEqual(judgeRelease(album, listing(album, shifted(-2500))).missing, [1]);
});

test("a requested live album accepts its live tracks", () => {
  const live = release(["Song A (Live)", "Song B (Live)"], { title: "Live at Wembley" });
  const files = live.tracks.map((track, index) =>
    fileFor(live, index, {
      path: `The Band/2015 - Live at Wembley/${pad(index + 1)} ${track.title}.flac`,
    }),
  );
  assert.equal(
    judgeRelease(live, listing(live, files, { albumLabel: "2015 - Live at Wembley" })).kind,
    "exact",
  );
});

test("an unrequested version in a label, folder, or file rejects the release", () => {
  const remixFolder = album.tracks.map((track, index) =>
    fileFor(album, index, {
      path: `The Band/Album (Remixes)/${pad(index + 1)} ${track.title}.flac`,
    }),
  );
  const instrumental = album.tracks.map((track, index) =>
    fileFor(album, index, {
      title: index === 1 ? `${track.title} (Instrumental)` : track.title,
    }),
  );
  for (const [name, offered, marker] of [
    ["artist label", listing(album, undefined, { artistLabel: "The Band Karaoke" }), "karaoke"],
    ["release folder", listing(album, remixFolder), "remix"],
    ["file title", listing(album, instrumental), "instrumental"],
  ] satisfies [unknown, unknown, unknown][]) {
    const verdict = judgeRelease(album, offered);
    assert.equal(verdict.kind, "rejected", name);
    assert.ok(verdict.markers.includes(marker), `${name}: ${JSON.stringify(verdict.markers)}`);
  }
});

test("a file naming its release's mix, such as mono or a stereo mix, still fills its place", () => {
  const labels = ["", " (Mono)", " - Mono Version", " (Stereo Mix)"];
  const files = album.tracks.map((track, index) =>
    fileFor(album, index, { title: `${track.title}${labels[index]}` }),
  );
  const verdict = judgeRelease(album, listing(album, files));
  assert.equal(verdict.kind, "exact", JSON.stringify(verdict.markers));
  assert.deepEqual(verdict.fileForTrack, [0, 1, 2, 3]);
});

test("a label naming another product, album, or live show rejects the release, and one naming only artist, year, or format does not", () => {
  for (const [albumLabel, reason] of [
    ["The Band - Discography", "other-product"],
    ["A Tribute to The Band", "other-product"],
    ["The Band - Greatest Hits", "other-product"],
    ["The Band - Other Record (2001)", "album-conflict"],
    ["Album (Live In London)", "unrequested-variant"],
    ["The Band - Live 2017", "unrequested-variant"],
    ["The Band - Live in Paris (2004)", "unrequested-variant"],
    ["Album (Covers Album)", "unrequested-variant"],
  ] satisfies [unknown, unknown][]) {
    const verdict = judgeRelease(album, listing(album, undefined, { albumLabel }));
    assert.equal(verdict.kind, "rejected", albumLabel);
    assert.equal(verdict.reason, reason, albumLabel);
  }
  const otherTag = album.tracks.map((_, index) => fileFor(album, index, { album: "Other Record" }));
  assert.equal(judgeRelease(album, listing(album, otherTag)).reason, "album-conflict");
  for (const albumLabel of [
    "The Band - 2001 [FLAC 24bit]",
    "(2001) Album [FLAC]",
    "The.Band-Album-2001-WEB-FLAC",
    "Album (Deluxe Edition)",
    null,
  ]) {
    assert.equal(
      judgeRelease(album, listing(album, undefined, { albumLabel })).kind,
      "exact",
      String(albumLabel),
    );
  }
});

test("every version word in a label names the folder's version, however the label notes it", () => {
  for (const [albumLabel, markers] of OTHER_VERSION_LABELS) {
    const verdict = judgeRelease(album, listing(album, undefined, { albumLabel }));
    assert.equal(verdict.reason, "unrequested-variant", albumLabel);
    assert.deepEqual(verdict.markers.toSorted(), markers.toSorted(), albumLabel);
  }
});

test("a live release group accepts live tracks and a live label without the word in its title", () => {
  const alive = release(["Deuce", "Strutter"], {
    title: "Alive!",
    artist: "KISS",
    secondaryTypes: ["Live"],
  });
  const liveFiles = alive.tracks.map((track, index) =>
    fileFor(alive, index, {
      title: `${track.title} (Live)`,
      path: `KISS/Alive! (Live 1975)/${pad(index + 1)} ${track.title} (Live).flac`,
    }),
  );
  assert.equal(
    judgeRelease(alive, listing(alive, liveFiles, { albumLabel: "Alive! (Live 1975)" })).kind,
    "exact",
  );

  const studio = { ...alive, secondaryTypes: [] };
  assert.equal(
    judgeRelease(studio, listing(studio, liveFiles, { albumLabel: "Alive! (Live 1975)" })).reason,
    "unrequested-variant",
  );
  const acoustic = alive.tracks.map((track, index) =>
    fileFor(alive, index, { title: `${track.title} (Acoustic)` }),
  );
  assert.deepEqual(judgeRelease(alive, listing(alive, acoustic)).markers, ["acoustic"]);
});

test("a pinned edition with a live disc accepts a label naming that disc, but not a live copy of a studio track", () => {
  const live = ["First Song (Live at the Paramount)", "Second Song (Live at the Paramount)"];
  const deluxe = release(["First Song", "Second Song", ...live], {
    discs: [
      [1, 1],
      [1, 2],
      [2, 1],
      [2, 2],
    ],
  });
  const files = (folder: string, overrides: (index: number) => Partial<ListingFile> = () => ({})) =>
    deluxe.tracks.map((track, index) =>
      fileFor(deluxe, index, {
        discNumber: track.discNumber,
        path: `The Band/${folder}/CD${track.discNumber}/${pad(track.trackNumber)} ${track.title}.flac`,
        ...overrides(index),
      }),
    );
  for (const albumLabel of [
    "The Band - Album (Deluxe Edition) (Bonus Live Disc)",
    "The Band - Album (Deluxe & Live Bonus Edition)",
  ]) {
    assert.equal(
      judgeRelease(deluxe, listing(deluxe, files(albumLabel), { albumLabel })).kind,
      "exact",
      albumLabel,
    );
  }
  const liveStudio = judgeRelease(
    deluxe,
    listing(
      deluxe,
      files("Album (Deluxe Edition)", (index) =>
        index === 0 ? { title: "First Song (Live)" } : {},
      ),
    ),
  );
  assert.equal(liveStudio.reason, "unrequested-variant");
  assert.deepEqual(liveStudio.missing, [0]);
  const standard = release(["First Song", "Second Song"]);
  assert.deepEqual(
    judgeRelease(
      standard,
      listing(standard, undefined, {
        albumLabel: "The Band - Album (Deluxe Edition) (Bonus Live Disc)",
      }),
    ).markers,
    ["live"],
  );
});

test("a release's own versions excuse a label only where they make up half of a disc of a quarter of the release", () => {
  const onDiscs = (manifest: Manifest) =>
    manifest.tracks.map((track, index) =>
      fileFor(manifest, index, { discNumber: track.discNumber }),
    );
  const judged = (manifest: Manifest, albumLabel: string) =>
    judgeRelease(manifest, listing(manifest, onDiscs(manifest), { albumLabel }));
  const bonus = release([
    "First Song",
    "Second Song",
    "Third Song",
    "Second Song (Live at the Troubadour)",
  ]);
  const studio = Array.from({ length: 7 }, (_, index) => `Song ${index + 1}`);
  const bonusDisc = (extra: string[]) =>
    release([...studio, ...extra], {
      discs: [
        ...studio.map((_, index): [number, number] => [1, index + 1]),
        ...extra.map((_, index): [number, number] => [2, index + 1]),
      ],
    });
  for (const albumLabel of ["The Band - Album (Live at Wembley)", "The Band - Album [Live]"]) {
    assert.deepEqual(judged(bonus, albumLabel).markers, ["live"], albumLabel);
    assert.deepEqual(
      judged(bonusDisc(["Song 2 (Live at the Troubadour)"]), albumLabel).markers,
      ["live"],
      albumLabel,
    );
    assert.deepEqual(
      judged(bonusDisc(["Song 2 (Live at the Troubadour)", "Song 8"]), albumLabel).markers,
      ["live"],
      albumLabel,
    );
  }
  const liveDisc = release(
    ["First Song", "Second Song", "Third Song", "First Song (Live)", "Second Song (Live)"],
    {
      discs: [
        [1, 1],
        [1, 2],
        [1, 3],
        [2, 1],
        [2, 2],
      ],
    },
  );
  assert.equal(
    judged(liveDisc, "The Band - Album (Deluxe Edition) (Bonus Live Disc)").kind,
    "exact",
  );
  const single = release(
    ["One", "One (XXXchange Remix)", "One (Demo Version)", "One (Instrumental)"],
    { title: "One" },
  );
  assert.equal(judged(single, "[2010] One (Remixes) - EP").kind, "exact");
  assert.deepEqual(judged(single, "One (Live)").markers, ["live"]);
});

test("a title in another script fits like an untitled file at its place, and a near spelling in that script does not fit", () => {
  const yoasobi = release(["夜に駆ける", "群青"], { title: "THE BOOK", artist: "YOASOBI" });
  const romanized = (overrides: (index: number) => Partial<ListingFile> = () => ({})) =>
    yoasobi.tracks.map((track, index) =>
      fileFor(yoasobi, index, {
        title: ["Yoru ni Kakeru", "Gunjou"][index],
        path: `YOASOBI/THE BOOK/${pad(index + 1)} ${["Yoru ni Kakeru", "Gunjou"][index]}.flac`,
        ...overrides(index),
      }),
    );
  assert.equal(judgeRelease(yoasobi, listing(yoasobi, romanized())).kind, "exact");
  assert.deepEqual(
    judgeRelease(yoasobi, listing(yoasobi, romanized(), { artistLabel: null })).missing,
    [0, 1],
  );
  assert.deepEqual(
    judgeRelease(
      yoasobi,
      listing(
        yoasobi,
        romanized((index) => (index ? {} : { durationMs: 183000 + 3000 })),
      ),
    ).missing,
    [0],
  );
  assert.deepEqual(
    judgeRelease(
      yoasobi,
      listing(
        yoasobi,
        romanized((index) => ({ trackNumber: 2 - index })),
      ),
    ).missing,
    [0, 1],
  );

  for (const [expected, offered] of [
    ["時", "詩"],
    ["愛", "哀"],
    ["Мой", "Мои"],
    ["かみ", "がみ"],
    ["Мой любимый город", "Мои любимый город"],
    ["Song がみ", "Song かみ"],
    ["कि", "की"],
    ["First Song", "Different Song"],
  ] satisfies [unknown, unknown][]) {
    const single = release([expected]);
    assert.deepEqual(
      judgeRelease(single, listing(single, [fileFor(single, 0, { title: offered })])).missing,
      [0],
      offered,
    );
  }
});

test("files numbered disc by hundred pair with their own disc", () => {
  const twoDiscs = release(["Alpha", "Beta", "Gamma", "Delta"], {
    discs: [
      [1, 1],
      [1, 2],
      [2, 1],
      [2, 2],
    ],
  });
  const hundreds = twoDiscs.tracks.map((track) => {
    const path = `The Band/Album/${track.discNumber}${pad(track.trackNumber)} - ${track.title}.flac`;
    return {
      ...parseListingTitle(path),
      artists: [],
      durationMs: track.durationMs,
      recordingMbid: null,
      path,
    };
  });
  assert.equal(judgeRelease(twoDiscs, listing(twoDiscs, hundreds)).kind, "exact");
  const swapped = hundreds.map((file, index) => ({
    ...file,
    trackNumber: [201, 202, 101, 102][index],
  }));
  assert.deepEqual(judgeRelease(twoDiscs, listing(twoDiscs, swapped)).missing, [0, 1, 2, 3]);
});

test("a file whose ISRC names the track's recording pairs despite a different title and length", () => {
  const pressed = release(["First Song", "Second Song"]);
  requireFixture(pressed.tracks[0]).recordingMbid = RECORDING;
  requireFixture(pressed.tracks[1]).recordingMbid = OTHER_RECORDING;
  const files = pressed.tracks.map((_, index) =>
    fileFor(pressed, index, {
      title:
        index === 0 ? "A Completely Different Title" : requireFixture(pressed.tracks[index]).title,
      durationMs: requireFixture(pressed.tracks[index]).durationMs + (index === 0 ? 5000 : 0),
      isrcRecordingMbid: index === 0 ? RECORDING : null,
    }),
  );
  const verdict = judgeRelease(pressed, listing(pressed, files));
  assert.equal(verdict.kind, "exact");
  assert.deepEqual(verdict.fileForTrack, [0, 1]);
});

test("an ISRC pairs a track whose title contradicts it in another script", () => {
  const script = release(["テスト曲その一", "テスト曲その二"]);
  requireFixture(script.tracks[0]).recordingMbid = RECORDING;
  const renamed = (stamped: boolean) =>
    script.tracks.map((_, index) =>
      fileFor(script, index, {
        title: index === 0 ? "別のテスト曲名" : requireFixture(script.tracks[index]).title,
        isrcRecordingMbid: stamped && index === 0 ? RECORDING : null,
      }),
    );
  assert.equal(judgeRelease(script, listing(script, renamed(false))).kind, "rejected");
  const verdict = judgeRelease(script, listing(script, renamed(true)));
  assert.equal(verdict.kind, "exact");
  assert.deepEqual(verdict.fileForTrack, [0, 1]);
});

test("an ISRC naming a recording off the release leaves the title match in charge", () => {
  const named = release(["First Song", "Second Song"]);
  requireFixture(named.tracks[0]).recordingMbid = RECORDING;
  const files = named.tracks.map((_, index) =>
    fileFor(named, index, { isrcRecordingMbid: OTHER_RECORDING }),
  );
  const verdict = judgeRelease(named, listing(named, files));
  assert.equal(verdict.kind, "exact");
  assert.deepEqual(verdict.fileForTrack, [0, 1]);
});

// An ISRC-unambiguous file: its ISRC resolves to one track's recording, that
// recording is on the release once, and no other file in the folder resolves to it.
const recordingOf = (n: number) => `5a1c0000-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("an unambiguous ISRC pairs every track whatever the order of the file numbers", () => {
  const nine = release(Array.from({ length: 9 }, (_, index) => `Song ${index + 1}`));
  nine.tracks.forEach((_, index) => {
    requireFixture(nine.tracks[index]).recordingMbid = recordingOf(index);
  });
  // A derangement: no file carries the number of its own place.
  const shuffled = [4, 8, 0, 2, 6, 1, 5, 3, 7];
  const files = nine.tracks.map((_, index) =>
    fileFor(nine, index, {
      trackNumber: shuffled[index]! + 1,
      path: `The Band/Album/${pad(shuffled[index]! + 1)} Song ${index + 1}.flac`,
      isrcRecordingMbid: recordingOf(index),
    }),
  );
  const verdict = judgeRelease(nine, listing(nine, files));
  assert.equal(verdict.kind, "exact");
  assert.deepEqual(verdict.fileForTrack, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.ok(verdict.pairings[0]?.[0]?.isrcUnambiguous);
});

test("an unambiguous ISRC is not vetoed by a credited artist that names another act", () => {
  const remixed = release(["First Song", "Second Song"]);
  requireFixture(remixed.tracks[0]).recordingMbid = recordingOf(1);
  requireFixture(remixed.tracks[1]).recordingMbid = recordingOf(2);
  const files = remixed.tracks.map((_, index) =>
    fileFor(remixed, index, {
      artists: index === 0 ? ["Some Remixer"] : [],
      isrcRecordingMbid: recordingOf(index + 1),
    }),
  );
  const verdict = judgeRelease(remixed, listing(remixed, files));
  assert.equal(verdict.kind, "exact");
  assert.deepEqual(verdict.fileForTrack, [0, 1]);
});

test("two files carrying the same ISRC are both held to their place", () => {
  const twins = release(["First Song", "Second Song"]);
  requireFixture(twins.tracks[0]).recordingMbid = recordingOf(1);
  requireFixture(twins.tracks[1]).recordingMbid = recordingOf(2);
  const files = [
    fileFor(twins, 0, { trackNumber: 2, isrcRecordingMbid: recordingOf(1) }),
    fileFor(twins, 0, { trackNumber: 2, isrcRecordingMbid: recordingOf(1) }),
    fileFor(twins, 1, { trackNumber: 2, isrcRecordingMbid: recordingOf(2) }),
  ];
  const verdict = judgeRelease(twins, listing(twins, files));
  assert.equal(verdict.kind, "rejected");
  assert.deepEqual(verdict.missing, [0]);
  assert.equal(verdict.fileForTrack[0], null);
});

test("a recording on the release twice is not exempt from its place", () => {
  const repeated = release(["First Song", "Other Song", "Third Song"]);
  requireFixture(repeated.tracks[0]).recordingMbid = recordingOf(1);
  requireFixture(repeated.tracks[1]).recordingMbid = recordingOf(2);
  requireFixture(repeated.tracks[2]).recordingMbid = recordingOf(1);
  const files = [
    fileFor(repeated, 0, { trackNumber: 2, isrcRecordingMbid: recordingOf(1) }),
    fileFor(repeated, 1, { isrcRecordingMbid: recordingOf(2) }),
    fileFor(repeated, 2, { isrcRecordingMbid: recordingOf(1) }),
  ];
  const verdict = judgeRelease(repeated, listing(repeated, files));
  assert.equal(verdict.kind, "rejected");
  assert.deepEqual(verdict.missing, [0]);
  assert.equal(verdict.fileForTrack[2], 2);
});
