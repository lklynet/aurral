// Regression corpus for the Soulseek adapter through the unified matching
// pipeline. Each case is a historical behavior from the old per-source
// matcher, re-expressed as: raw slskd results → buildSourceCandidates →
// decisions. Identity correctness gates the candidate list; quality profile
// preference only orders candidates that already passed identity.

import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  buildSourceCandidates,
  usableEvaluationEntries,
} from "../../backend/services/trackMatching/index.ts";

type SearchInput = NonNullable<Parameters<typeof buildSourceCandidates>[0]>;
import { orderAdvertisedQualityCandidates } from "../../backend/services/qualityProfileModel.ts";
import { requireFixture } from "../playlists/fixtures.ts";

type SoulseekResult = NonNullable<SearchInput["results"]>[number] & { size?: number };

const result = (overrides: SoulseekResult) => ({
  size: 30000000,
  slots: true,
  bitrate: 900,
  speed: 700000,
  ...overrides,
});

async function evaluate(
  results: SoulseekResult[],
  track: SearchInput["request"],
  options: SearchInput["options"] = {},
) {
  return buildSourceCandidates({
    source: "soulseek",
    results,
    request: track,
    options,
  });
}

function usableFileNames(evaluation: Awaited<ReturnType<typeof evaluate>>) {
  return usableEvaluationEntries(evaluation).map((entry) =>
    String(requireFixture(entry.candidate).raw.file),
  );
}

test("dash-separated remasters and requested edits retain the complete recording title", async () => {
  for (const [artistName, trackName, filename, length, decision] of [
    [
      "Queen",
      "Bohemian Rhapsody",
      "Queen - Bohemian Rhapsody - Remastered 2011.mp3",
      355,
      "accept",
    ],
    ["Queen", "Bohemian Rhapsody", "Queen - Bohemian Rhapsody.mp3", 355, "accept"],
    [
      "Artist Name",
      "Wide Awake Tonight - Radio Edit",
      "11 - Artist Name - Wide Awake Tonight - Radio Edit.mp3",
      200,
      "accept",
    ],
    [
      "Artist Name",
      "Wide Awake Tonight - Radio Edit",
      "11 - Artist Name - Wide Awake Tonight (Radio Edit).mp3",
      200,
      "accept",
    ],
    ["Darude", "Sandstorm", "Darude - Sandstorm - Extended Mix.mp3", 200, "reject"],
    ["Darude", "Sandstorm", "Darude - Sandstorm - Live.mp3", 200, "reject"],
  ] satisfies [unknown, unknown, unknown, unknown, unknown][]) {
    const evaluation = await evaluate(
      [
        result({
          user: "u",
          file: `Music\\${artistName}\\Album\\${filename}`,
          length,
        }),
      ],
      { artistName, trackName, durationMs: length * 1000 },
    );
    assert.equal(evaluation.evaluations[0]?.decision, decision, filename);
  }
});

test("Soulseek filenames preserve non-Latin title identity", async () => {
  for (const [trackName, offered, decision] of [
    ["Мой", "Мои", "reject"],
    ["かみ", "がみ", "reject"],
    ["時", "詩", "reject"],
    ["愛", "哀", "reject"],
    ["Мой любимый город", "Мои любимый город", "reject"],
    ["がみ", "か\u3099み", "accept"],
    ["Мой", "Мой", "accept"],
  ] satisfies [unknown, unknown, unknown][]) {
    const evaluation = await evaluate(
      [
        result({
          user: "u",
          file: `Music\\X\\Album\\X - ${offered}.mp3`,
          length: 200,
        }),
      ],
      { artistName: "X", trackName, durationMs: 200000 },
    );
    assert.equal(evaluation.evaluations[0]?.decision, decision, `${trackName}/${offered}`);
  }
});

test("same-title single from the wrong artist is not offered as a candidate", async () => {
  const evaluation = await evaluate(
    [
      result({
        user: "wrongArtist",
        file: "Shared\\Sophia Stel\\Object Permanence {mbid:4d55c255-f2ae-4eb1-93e3-724898b132d0} {Single}\\Sophia Stel_Object Permanence_02_Object Permanence.flac",
        speed: 700000,
      }),
    ],
    {
      artistName: "Arm's Length",
      trackName: "Object Permanence",
      albumName: "Object Permanence - Single",
      releaseYear: "2019",
      artistAliases: [],
    },
  );
  assert.deepEqual(usableFileNames(evaluation), []);
});

test("same-title single from the right artist is offered", async () => {
  const evaluation = await evaluate(
    [
      result({
        user: "rightArtist",
        file: "Shared\\Arm's Length\\Object Permanence {Single}\\Arm's Length - Object Permanence.flac",
        speed: 700000,
      }),
    ],
    {
      artistName: "Arm's Length",
      trackName: "Object Permanence",
      albumName: "Object Permanence - Single",
      releaseYear: "2019",
      artistAliases: [],
    },
  );
  assert.equal(usableFileNames(evaluation).length, 1);
  assert.match(String(usableFileNames(evaluation)[0]), /Object Permanence\.flac$/);
});

test("folder with a matching tracklist fingerprint wins over a same-title file in a misc folder", async () => {
  const evaluation = await evaluate(
    [
      result({
        user: "weakUser",
        file: "Franz Ferdinand\\Misc\\01 - Take Me Out.flac",
        speed: 900000,
      }),
      result({
        user: "albumUser",
        file: "Franz Ferdinand\\Franz Ferdinand (2004)\\01 - Jacqueline.flac",
      }),
      result({
        user: "albumUser",
        file: "Franz Ferdinand\\Franz Ferdinand (2004)\\02 - Tell Her Tonight.flac",
      }),
      result({
        user: "albumUser",
        file: "Franz Ferdinand\\Franz Ferdinand (2004)\\03 - Take Me Out.flac",
      }),
    ],
    {
      artistName: "Franz Ferdinand",
      trackName: "Take Me Out",
      albumName: "Franz Ferdinand",
      releaseYear: "2004",
      artistAliases: [],
      albumTrackCount: 3,
      albumTrackTitles: ["Jacqueline", "Tell Her Tonight", "Take Me Out"],
      trackNumber: 3,
    },
  );
  const usable = usableEvaluationEntries(evaluation);
  assert.ok(usable.length > 0);
  // The misc-folder sibling ("01 - Take Me Out" parsed with no artist) must
  // not beat the release folder whose tracklist matches the request.
  assert.match(
    String(requireFixture(requireFixture(usable[0]).candidate).raw.file),
    /03 - Take Me Out\.flac$/,
  );
  assert.ok(
    requireFixture(usable[0]).distance <= requireFixture(usable[usable.length - 1]).distance,
  );
});

test("self-titled folder with a conflicting year is downgraded from accept to verify", async () => {
  const evaluation = await evaluate(
    [
      result({
        user: "oldAlbumUser",
        file: "Weezer\\Weezer (1994)\\01 - My Name Is Jonas.flac",
        speed: 900000,
      }),
    ],
    {
      artistName: "Weezer",
      trackName: "My Name Is Jonas",
      albumName: "Weezer",
      releaseYear: "2026",
      artistAliases: [],
    },
  );
  const usable = usableEvaluationEntries(evaluation);
  assert.equal(usable.length, 1);
  assert.equal(usable[0]?.decision, "verify");
  assert.equal(usable[0]?.aurralEvidence?.year?.conflicting, true);
});

test("a fitting album folder beats a same-title file from a wrong-artist album", async () => {
  const evaluation = await evaluate(
    [
      result({
        user: "wrongAlbumUser",
        file: "Dashboard Confessional\\2001 The Places You Have Come to Fear the Most\\0101 - The Brilliant Dance (FLAC).flac",
        speed: 900000,
      }),
      result({
        user: "rentalsUser",
        file: "The Rentals\\Return Of The Rentals [1995]\\02 - The Rentals - Brilliant Boy.flac",
      }),
      result({
        user: "rentalsUser",
        file: "The Rentals\\Return Of The Rentals [1995]\\01 - The Rentals - Warm.flac",
      }),
    ],
    {
      artistName: "The Rentals",
      trackName: "Brilliant Boy",
      albumName: "Return of the Rentals",
      releaseYear: "1995",
      artistAliases: [],
      albumTrackCount: 2,
      albumTrackTitles: ["Warm", "Brilliant Boy"],
      trackNumber: 2,
    },
  );
  const usable = usableEvaluationEntries(evaluation);
  assert.ok(usable.length > 0);
  assert.match(
    String(requireFixture(requireFixture(usable[0]).candidate).raw.file),
    /Brilliant Boy\.flac$/,
  );
  assert.match(
    String(requireFixture(requireFixture(usable[0]).candidate).raw.file),
    /Return Of The Rentals/,
  );
});

test("falls back to a valid track outside the album folder when the album folder lacks it", async () => {
  const evaluation = await evaluate(
    [
      result({
        user: "albumUser",
        file: "Artist Name\\Album Name (1999)\\02 - Other Song.flac",
        speed: 900000,
      }),
      result({
        user: "singleUser",
        file: "Artist Name\\Misc Folder\\Correct Track.mp3",
        bitrate: 320,
        speed: 600000,
      }),
    ],
    {
      artistName: "Artist Name",
      trackName: "Correct Track",
      albumName: "Album Name",
      releaseYear: "1999",
      artistAliases: [],
      albumTrackCount: 2,
      albumTrackTitles: ["Correct Track", "Other Song"],
      trackNumber: 1,
    },
  );
  const usable = usableEvaluationEntries(evaluation);
  assert.ok(usable.length > 0);
  assert.match(
    String(requireFixture(requireFixture(usable[0]).candidate).raw.file),
    /Correct Track\.mp3$/,
  );
  assert.equal(
    usable.some((entry) => /Other Song/.test(String(requireFixture(entry.candidate).raw.file))),
    false,
  );
});

test("a compilation track is found in its own artist's folders, never vouched for by a Various Artists folder", async () => {
  const evaluation = await evaluate(
    [
      result({
        user: "artistUser",
        file: "Fleetwood Mac\\1977 - Rumours\\04 - You Make Loving Fun.flac",
        length: 217,
      }),
      result({
        user: "coverUser",
        file: "Various Artists\\Soft Rock Covers\\05 - A Cover Band - You Make Loving Fun.mp3",
        length: 217,
      }),
    ],
    {
      artistName: "Various Artists",
      artistAliases: ["Fleetwood Mac"],
      trackName: "You Make Loving Fun",
      albumName: "70s Gold",
      durationMs: 217000,
    },
  );
  assert.deepEqual(usableFileNames(evaluation), [
    "Fleetwood Mac\\1977 - Rumours\\04 - You Make Loving Fun.flac",
  ]);
});

test("live variant is rejected by contradiction when the requested track is plain", async () => {
  const evaluation = await evaluate(
    [
      result({
        user: "liveUser",
        file: "Artist Name\\Album Name\\01 - Correct Track (Live).flac",
        speed: 900000,
      }),
      result({
        user: "studioUser",
        file: "Artist Name\\Singles\\Correct Track.mp3",
        bitrate: 320,
        speed: 450000,
      }),
    ],
    {
      artistName: "Artist Name",
      trackName: "Correct Track",
      albumName: "Album Name",
      artistAliases: [],
    },
  );
  assert.match(String(usableFileNames(evaluation)[0]), /Correct Track\.mp3$/);
  const live = evaluation.evaluations.find((entry) =>
    /Live/.test(String(requireFixture(entry.candidate).raw.file)),
  );
  assert.ok(live != null);
  assert.equal(live.decision, "reject");
  assert.ok(live.contradictions.includes("live"));
});

test("strong title and album match is usable without the artist anywhere in the path", async () => {
  const evaluation = await evaluate(
    [
      result({
        user: "albumUser",
        file: "Misc\\Demon Days\\03 - Feel Good Inc..flac",
        speed: 900000,
      }),
    ],
    {
      artistName: "Gorillaz",
      trackName: "Feel Good Inc.",
      albumName: "Demon Days",
      releaseYear: "2005",
      artistAliases: [],
      albumTrackCount: 15,
    },
  );
  const usable = usableEvaluationEntries(evaluation);
  // Nobody in the path names Gorillaz: retain this only for strict
  // post-download review, never as a straight accept.
  assert.equal(usable.length, 1);
  assert.equal(usable[0]?.decision, "review");
  assert.equal(
    usable[0]?.reasons.some((reason) => reason.includes("requested artist")),
    true,
  );
});

test("locked slskd files are ignored", async () => {
  const evaluation = await evaluate(
    [
      result({
        user: "lockedUser",
        file: "Artist Name\\Album Name\\01 - Correct Track.flac",
        slots: false,
        locked: true,
        speed: 900000,
      }),
      result({
        user: "openUser",
        file: "Artist Name\\Album Name\\01 - Correct Track.mp3",
        locked: false,
        bitrate: 320,
        speed: 700000,
      }),
    ],
    {
      artistName: "Artist Name",
      trackName: "Correct Track",
      albumName: "Album Name",
      artistAliases: [],
    },
  );
  const users = usableEvaluationEntries(evaluation).map(
    (entry) => requireFixture(entry.candidate).raw.user,
  );
  assert.equal(users.includes("lockedUser"), false);
  assert.equal(evaluation.evaluations.length, 1);
});

test("blacklisted users are excluded; queued users only lose ordering, not eligibility", async () => {
  const evaluation = await evaluate(
    [
      result({
        user: "deadUser",
        file: "Artist Name\\Album Name\\01 - Correct Track.flac",
        speed: 900000,
      }),
      result({
        user: "queuedUser",
        file: "Artist Name\\Album Name\\01 - Correct Track.flac",
        speed: 900000,
      }),
      result({
        user: "healthyUser",
        file: "Artist Name\\Album Name\\01 - Correct Track.mp3",
        bitrate: 320,
        speed: 700000,
      }),
    ],
    {
      artistName: "Artist Name",
      trackName: "Correct Track",
      albumName: "Album Name",
      artistAliases: [],
    },
    {
      isUserBlacklisted: (user) => user === "deadUser",
    },
  );
  const users = usableEvaluationEntries(evaluation).map(
    (entry) => requireFixture(entry.candidate).raw.user,
  );
  assert.equal(users.includes("deadUser"), false);
  assert.ok(users.includes("healthyUser"));
  assert.ok(users.includes("queuedUser"));
});

test("soulseek backslash paths for albums are usable", async () => {
  const evaluation = await evaluate(
    [
      result({
        user: "deveng",
        file: "music\\From Autumn To Ashes\\The Fiction We Live\\01 The After Dinner Payback.flac",
        slots: 1,
        speed: 7440000,
      }),
    ],
    {
      artistName: "From Autumn to Ashes",
      trackName: "The After Dinner Payback",
      albumName: "The Fiction We Live",
      releaseYear: "2003",
      trackNumber: 1,
      albumTrackCount: 12,
    },
  );
  const usable = usableEvaluationEntries(evaluation);
  assert.ok(usable.length > 0);
  assert.match(
    String(requireFixture(requireFixture(usable[0]).candidate).raw.file),
    /After Dinner Payback\.flac$/,
  );
});

test("requested mix variant accepts an undeclared file and rejects a different mix", async () => {
  const track = {
    artistName: "Artist Name",
    trackName: "Wide Awake Tonight - Radio Edit",
    albumName: "Album Name",
    releaseYear: "2004",
    trackNumber: 11,
    albumTrackCount: 13,
    durationMs: 226000,
    artistAliases: [],
  };
  const undeclared = await evaluate(
    [
      result({
        user: "silentUser",
        file: "Artist Name\\Album Name (2004)\\11 - Wide Awake Tonight.mp3",
        bitrate: 320,
      }),
    ],
    track,
  );
  assert.equal(usableFileNames(undeclared).length, 0);

  const declared = await evaluate(
    [
      result({
        user: "labelledUser",
        file: "Artist Name\\Album Name (2004)\\11 - Wide Awake Tonight (Radio Edit).mp3",
        bitrate: 320,
      }),
    ],
    track,
  );
  assert.equal(usableFileNames(declared).length, 1);

  const extended = await evaluate(
    [
      result({
        user: "extendedUser",
        file: "Artist Name\\Album Name (2004)\\11 - Wide Awake Tonight (Extended Mix).mp3",
        bitrate: 320,
      }),
    ],
    track,
  );
  assert.deepEqual(usableFileNames(extended), []);
  const rejected = requireFixture(extended.evaluations[0]);
  assert.equal(rejected.decision, "reject");
  assert.ok(rejected.contradictions.includes("extended-mix"));
});

test("plain request rejects candidates declaring a mix variant", async () => {
  const evaluation = await evaluate(
    [
      result({
        user: "extendedUser",
        file: "Artist Name\\Album Name (2004)\\11 - Wide Awake Tonight (Extended Mix).mp3",
        bitrate: 320,
      }),
    ],
    {
      artistName: "Artist Name",
      trackName: "Wide Awake Tonight",
      albumName: "Album Name",
      releaseYear: "2004",
      trackNumber: 11,
      albumTrackCount: 13,
      artistAliases: [],
    },
  );
  assert.deepEqual(usableFileNames(evaluation), []);
});

test("filename artist parsing: exact, shared-word, numeric, and scene-style artists", async () => {
  const exact = await evaluate(
    [
      result({
        user: "compilationUser",
        file: "Various\\Top 100 Hits of 2004\\82. Marlow Vance - Wide Awake Tonight.mp3",
        bitrate: 320,
      }),
    ],
    {
      artistName: "Marlow Vance",
      trackName: "Wide Awake Tonight",
      albumName: "Album Name",
      releaseYear: "2004",
      artistAliases: [],
    },
  );
  assert.equal(usableFileNames(exact).length, 1);

  const otherArtist = await evaluate(
    [
      result({
        user: "compilationUser",
        file: "Various\\Top 100 Hits of 2004\\82. Priya Raman - Wide Awake Tonight.mp3",
        bitrate: 320,
      }),
    ],
    {
      artistName: "Marlow Vance",
      trackName: "Wide Awake Tonight",
      albumName: "Album Name",
      releaseYear: "2004",
      artistAliases: [],
    },
  );
  assert.deepEqual(usableFileNames(otherArtist), []);

  const sharedWord = await evaluate(
    [
      result({
        user: "compilationUser",
        file: "Various\\Top 100 Hits of 2004\\82. Marlow Sinclair - Wide Awake Tonight.mp3",
        bitrate: 320,
      }),
    ],
    {
      artistName: "Marlow Vance",
      trackName: "Wide Awake Tonight",
      albumName: "Album Name",
      releaseYear: "2004",
      artistAliases: [],
    },
  );
  assert.deepEqual(usableFileNames(sharedWord), []);

  const numeric = await evaluate(
    [
      result({
        user: "compilationUser",
        file: "Various\\Club Hits\\07. 50 Cent - In Da Club.mp3",
        bitrate: 320,
      }),
    ],
    {
      artistName: "50 Cent",
      trackName: "In Da Club",
      albumName: "Album Name",
      releaseYear: "2003",
      artistAliases: [],
    },
  );
  assert.equal(usableFileNames(numeric).length, 1);

  const sceneFile = "Music\\Downloads\\01-jay-z-some_song.flac";
  const scene = await evaluate([result({ user: "u", file: sceneFile, length: 200 })], {
    artistName: "Jay-Z",
    trackName: "Some Song",
  });
  assert.deepEqual(usableFileNames(scene), [sceneFile]);

  const sceneOtherArtist = await evaluate(
    [result({ user: "u", file: "Music\\Downloads\\01-other_band-night_drive.flac", length: 200 })],
    { artistName: "Glass Coast", trackName: "Night Drive" },
  );
  assert.deepEqual(usableFileNames(sceneOtherArtist), []);
});

test("title - artist filenames do not credit the trailing segment as the artist", async () => {
  const evaluation = await evaluate(
    [
      result({
        user: "ripUser",
        file: "Various\\Rips\\Wide Awake Tonight - Marlow Vance.mp3",
        bitrate: 320,
      }),
    ],
    {
      artistName: "Marlow Vance",
      trackName: "Wide Awake Tonight",
      albumName: "Album Name",
      releaseYear: "2004",
      artistAliases: [],
    },
  );
  assert.deepEqual(usableFileNames(evaluation), []);
});

test("a filename naming a different artist is rejected even in an album-matching folder", async () => {
  const evaluation = await evaluate(
    [
      result({
        user: "albumUser",
        file: "Some Person\\Album Name (2004)\\05. Other Artist - Wide Awake Tonight.mp3",
        bitrate: 320,
      }),
    ],
    {
      artistName: "Marlow Vance",
      trackName: "Wide Awake Tonight",
      albumName: "Album Name",
      releaseYear: "2004",
      artistAliases: [],
    },
  );
  assert.deepEqual(usableFileNames(evaluation), []);
});

test("Soulseek filenames with the album before the track match the requested song", async () => {
  const songs = [
    {
      artist: "Radiohead",
      album: "OK Computer",
      title: "Paranoid Android",
      year: "1997",
      duration: 383,
    },
    { artist: "Nas", album: "Illmatic", title: "N.Y. State of Mind", year: "1994", duration: 294 },
    {
      artist: "Solange",
      album: "A Seat at the Table",
      title: "Cranes in the Sky",
      year: "2016",
      duration: 251,
    },
    {
      artist: "Wilfrido Vargas",
      album: "El Africano",
      title: "El Africano",
      year: "1988",
      duration: 240,
    },
  ];
  const styles = [
    (s: (typeof songs)[number]) => `${s.artist} - ${s.album} - 02 - ${s.title}.flac`,
    (s: (typeof songs)[number]) => `${s.artist} - ${s.album} - 02 ${s.title}.flac`,
    (s: (typeof songs)[number]) => `${s.artist} - ${s.album} - 02. ${s.title}.flac`,
    (s: (typeof songs)[number]) => `${s.artist} - ${s.album} (${s.year}) - 02 - ${s.title}.flac`,
    (s: (typeof songs)[number]) => `${s.artist} - (${s.year}) ${s.album} - 02 - ${s.title}.flac`,
    (s: (typeof songs)[number]) => `${s.artist}_${s.album}_02_${s.title}.flac`,
  ];
  for (const song of songs) {
    for (const style of styles) {
      const filename = style(song);
      const evaluation = await evaluate(
        [result({ user: "peer", file: `Shared\\Folder\\${filename}`, length: song.duration })],
        {
          artistName: song.artist,
          trackName: song.title,
          albumName: song.album,
          releaseYear: song.year,
          trackNumber: 2,
          durationMs: song.duration * 1000,
        },
      );
      assert.equal(evaluation.evaluations[0]?.decision, "accept", filename);
      assert.equal(evaluation.evaluations[0]?.candidate?.trackNumber, 2, filename);
      assert.equal(evaluation.evaluations[0]?.aurralEvidence.trackNumber.mismatch, false, filename);
    }
  }

  const request = {
    artistName: "Radiohead",
    trackName: "Paranoid Android",
    albumName: "OK Computer",
    releaseYear: "1997",
    trackNumber: 2,
    durationMs: 383000,
  };
  for (const [label, filename, length] of [
    ["other song", "Radiohead - OK Computer - 03 - Subterranean Homesick Alien.flac", 383],
    ["other artist", "Other Artist - OK Computer - 02 - Paranoid Android.flac", 383],
    ["live version", "Radiohead - OK Computer - 02 - Paranoid Android (Live).flac", 383],
    ["wrong length", "Radiohead - OK Computer - 02 - Paranoid Android.flac", 473],
  ] satisfies [string, string, number][]) {
    const evaluation = await evaluate(
      [result({ user: "peer", file: `Shared\\Folder\\${filename}`, length })],
      request,
    );
    assert.deepEqual(usableFileNames(evaluation), [], label);
  }
});

test("the folder artist score survives a guest-artist filename", async () => {
  const evaluation = await evaluate(
    [
      result({
        user: "albumUser",
        file: "Marlow Vance\\Album Name (2004)\\03 - Guest Person - Wide Awake Tonight.mp3",
        bitrate: 320,
      }),
    ],
    {
      artistName: "Marlow Vance",
      trackName: "Wide Awake Tonight",
      albumName: "Album Name",
      releaseYear: "2004",
      artistAliases: [],
    },
  );
  const usable = usableEvaluationEntries(evaluation);
  assert.equal(usable.length, 1);
  assert.equal(usable[0]?.decision, "verify");
});

test("'live' inside ordinary title words is not a variant", async () => {
  const evaluation = await evaluate(
    [
      result({
        user: "albumUser",
        file: "Artist\\The Fiction We Live\\03 - The Fiction We Live.flac",
        slots: 1,
        speed: 700000,
      }),
    ],
    {
      artistName: "From Autumn to Ashes",
      trackName: "The Fiction We Live",
      albumName: "The Fiction We Live",
      releaseYear: "2003",
      trackNumber: 3,
    },
  );
  const usable = usableEvaluationEntries(evaluation);
  assert.equal(usable.length, 1);
  assert.equal((requireFixture(usable[0]).contradictions ?? []).length, 0);
});

test("quality profile orders identity-passing candidates without excluding the folder file", async () => {
  const folder = "Shared\\El Canto Del Loco\\Por Mi y por Todos Mis Companeros (2009)";
  const track = {
    artistName: "El Canto Del Loco",
    trackName: "Aunque Tu No Lo Sepas",
    albumName: "Por Mi y por Todos Mis Companeros",
    releaseYear: "2009",
    artistAliases: [],
  };
  const results = [
    result({
      user: "peer",
      file: `${folder}\\04 - El Canto Del Loco - Aunque Tu No Lo Sepas.flac`,
      bitrate: null,
      size: 30000000,
    }),
    result({
      user: "peer",
      file: `${folder}\\04 - El Canto Del Loco - Aunque Tu No Lo Sepas.mp3`,
      bitrate: 320,
      size: 9000000,
    }),
  ];
  const evaluation = await evaluate(results, track);
  const usable = usableEvaluationEntries(evaluation);
  assert.equal(usable.length, 2);
  const mp3Profile = {
    order: ["mp3-320", "flac-standard"],
    enabled: ["mp3-320"],
    cutoff: "mp3-320",
  };
  const ordered = orderAdvertisedQualityCandidates(usable, {
    profile: mp3Profile,
    readName: (entry) => String(requireFixture(entry.candidate).raw.file),
    readBitrate: (entry) => entry.candidate?.raw?.bitrate,
  });
  assert.ok(String(requireFixture(requireFixture(ordered[0]).candidate).raw.file).endsWith(".mp3"));
});

test("single-file folders outside the fitting set stay reachable when identity is strong", async () => {
  const album = "Por Mi y por Todos Mis Companeros";
  const titles = [
    "Aunque Tu No Lo Sepas",
    "Zapatillas",
    "La Madre de Jose",
    "Puede Ser",
    "Peter Pan",
    "Besos",
    "Volveras",
    "Son Suenos",
    "El Chico",
    "Contigo",
    "Insoportable",
    "A Ti",
  ];
  const track = {
    artistName: "El Canto Del Loco",
    trackName: "Aunque Tu No Lo Sepas",
    albumName: album,
    releaseYear: "2009",
    artistAliases: [],
    albumTrackCount: 12,
    albumTrackTitles: titles,
    trackNumber: 1,
  };
  const albumFolder = titles.map((title, index) =>
    result({
      user: "albumPeer",
      file: `Peer1\\El Canto Del Loco\\${album} (2009)\\${String(index + 1).padStart(2, "0")} - ${title}.mp3`,
      bitrate: 320,
      size: 9000000,
    }),
  );
  const loose = [
    result({
      user: "loosePeerA",
      file: `PeerA\\${album}\\01 - Aunque Tu No Lo Sepas.mp3`,
      bitrate: 320,
      size: 9100000,
    }),
    result({
      user: "loosePeerB",
      file: `PeerB\\${album}\\Aunque Tu No Lo Sepas.mp3`,
      bitrate: 320,
      size: 9200000,
    }),
  ];
  const evaluation = await evaluate([...albumFolder, ...loose], track);
  const usable = usableEvaluationEntries(evaluation);
  const users = [...new Set(usable.map((entry) => requireFixture(entry.candidate).raw.user))];
  assert.ok(users.includes("albumPeer"));
  assert.ok(users.includes("loosePeerA"));
  assert.ok(users.includes("loosePeerB"));
  assert.equal(usable[0]?.candidate?.raw.user, "albumPeer");
});

test("sibling-track conflict rejects a same-title different-track candidate", async () => {
  for (const artistName of ["Artist Name", "Various Artists"]) {
    const evaluation = await evaluate(
      [
        result({
          user: "albumUser",
          file: `${artistName}\\Album Name (2019)\\02 - Hole In The Sheet.mp3`,
          bitrate: 320,
        }),
      ],
      {
        artistName,
        trackName: "Hole In The Sheet",
        albumName: "Album Name",
        releaseYear: "2019",
        artistAliases: [],
        albumTrackTitles: ["Hole In The Sheet", "Hole In My Sheet"],
        trackNumber: 1,
      },
    );
    const usable = usableEvaluationEntries(evaluation);
    assert.equal(usable.length, 0);
    assert.ok(evaluation.evaluations[0]?.contradictions.includes("sibling-track-index"));
  }
});

test("wrong track number with imperfect metadata is rejected; exact identity rescues it", async () => {
  const track = {
    artistName: "Artist Name",
    trackName: "Track Number Three",
    albumName: "Album Name",
    releaseYear: "2019",
    trackNumber: 2,
    artistAliases: [],
  };
  const wrongSong = await evaluate(
    [
      result({
        user: "albumUser",
        file: "Artist Name\\Album Name (2019)\\03 - A Different Song Entirely.mp3",
        bitrate: 320,
      }),
    ],
    track,
  );
  assert.deepEqual(usableFileNames(wrongSong), []);

  // The old matcher's rule, preserved: a near-exact title rescue is allowed
  // (the file is probably the right recording at the wrong position).
  const exactTitle = await evaluate(
    [
      result({
        user: "albumUser",
        file: "Artist Name\\Album Name (2019)\\03 - Track Number Three.mp3",
        bitrate: 320,
      }),
    ],
    track,
  );
  assert.equal(usableFileNames(exactTitle).length, 1);
});

test("track number parsed from the filename satisfies the expected position", async () => {
  const evaluation = await evaluate(
    [
      result({
        user: "albumUser",
        file: "Artist Name\\Album Name (2019)\\02 - Second Song.mp3",
        bitrate: 320,
      }),
    ],
    {
      artistName: "Artist Name",
      trackName: "Second Song",
      albumName: "Album Name",
      releaseYear: "2019",
      trackNumber: 2,
      artistAliases: [],
    },
  );
  const usable = usableEvaluationEntries(evaluation);
  assert.equal(usable.length, 1);
  assert.equal(usable[0]?.aurralEvidence.trackNumber.mismatch, false);
});

test("advertised duration: near matches are usable, far matches are not offered", async () => {
  const track = {
    artistName: "Massive Attack",
    trackName: "Teardrop",
    albumName: "Mezzanine",
    durationMs: 226000,
  };
  const near = await evaluate(
    [result({ user: "peer", file: "Massive Attack/Mezzanine/Teardrop.mp3", length: 224 })],
    track,
  );
  assert.equal(usableFileNames(near).length, 1);

  const far = await evaluate(
    [result({ user: "peer", file: "Massive Attack/Mezzanine/Teardrop.mp3", length: 340 })],
    track,
  );
  assert.deepEqual(usableFileNames(far), []);

  const noAdvertised = await evaluate(
    [result({ user: "peer", file: "Massive Attack/Mezzanine/Teardrop.mp3" })],
    track,
  );
  assert.equal(usableFileNames(noAdvertised).length, 1);

  const noExpected = await evaluate(
    [result({ user: "peer", file: "Massive Attack/Mezzanine/Teardrop.mp3", length: 340 })],
    { artistName: "Massive Attack", trackName: "Teardrop", albumName: "Mezzanine" },
  );
  assert.equal(usableFileNames(noExpected).length, 1);

  const withinWindow = await evaluate(
    [result({ user: "peer", file: "Massive Attack/Mezzanine/Teardrop.mp3", length: 199 })],
    track,
  );
  assert.equal(usableFileNames(withinWindow).length, 0);
});

test("the correct-duration file wins over a longer off-duration copy in the same folder", async () => {
  const evaluation = await evaluate(
    [
      result({
        user: "peer",
        file: "Massive Attack/Mezzanine/Teardrop.flac",
        length: 420,
        speed: 9000000,
      }),
      result({
        user: "peer",
        file: "Massive Attack/Mezzanine/Teardrop.mp3",
        length: 226,
        speed: 700000,
      }),
    ],
    {
      artistName: "Massive Attack",
      trackName: "Teardrop",
      albumName: "Mezzanine",
      durationMs: 226000,
    },
  );
  const usable = usableEvaluationEntries(evaluation);
  assert.equal(usable.length, 1);
  assert.match(
    String(requireFixture(requireFixture(usable[0]).candidate).raw.file),
    /\/Teardrop\.mp3$/,
  );
});

test("a copy whose listed size cannot hold its length is not offered, even at the exact length", async () => {
  const track = {
    artistName: "The Used",
    trackName: "Let It Bleed",
    albumName: "In Love and Death",
    durationMs: 190693,
  };
  const silent = result({
    user: "fast",
    file: "Music/The Used/In Love and Death/03 - Let It Bleed.flac",
    length: 190.693,
    size: 39336,
    speed: 9000000,
  });
  const real = result({
    user: "slow",
    file: "Music/The Used/In Love and Death/03 - Let It Bleed.flac",
    length: 191,
    size: 23300000,
    speed: 100000,
  });
  assert.deepEqual(
    usableEvaluationEntries(await evaluate([silent, real], track)).map((entry) => [
      requireFixture(entry.candidate).raw.user,
      entry.decision,
    ]),
    [["slow", "accept"]],
  );

  const pregap = result({
    user: "fast",
    file: "Music/The Used/In Love and Death/07 - [silence].flac",
    length: 4,
    size: 10755,
    speed: 9000000,
  });
  assert.deepEqual(
    usableEvaluationEntries(
      await evaluate([pregap], { ...track, trackName: "[Silence]", durationMs: 4000 }),
    ).map((entry) => requireFixture(entry.candidate).raw.user),
    ["fast"],
  );
});

test("a single's own track number does not reject it for an album track request", async () => {
  const request = {
    artistName: "Radiohead",
    trackName: "Paranoid Android",
    albumName: "OK Computer",
    durationMs: 383000,
    trackNumber: 2,
    albumTrackTitles: ["Airbag", "Paranoid Android", "Subterranean Homesick Alien"],
  };
  const single = await evaluate(
    [
      result({
        user: "u",
        file: "Music\\Radiohead\\Paranoid Android (Single)\\01 - Paranoid Android.flac",
        length: 383,
      }),
    ],
    request,
  );
  assert.deepEqual(usableFileNames(single), [
    "Music\\Radiohead\\Paranoid Android (Single)\\01 - Paranoid Android.flac",
  ]);
  const misplaced = await evaluate(
    [
      result({
        user: "u",
        file: "Music\\Radiohead\\OK Computer\\01 - Paranoid Android.flac",
        length: 383,
      }),
    ],
    request,
  );
  assert.deepEqual(usableFileNames(misplaced), []);
});

test("a punctuation-only artist still rules out a different filename artist", async () => {
  const evaluation = await evaluate(
    ["!!!", "Other Artist"].map((artist) =>
      result({ user: "peer", file: `Music/Album/01 - ${artist} - First.flac`, length: 180 }),
    ),
    { artistName: "!!!", trackName: "First", albumName: "Album", durationMs: 180000 },
  );
  assert.deepEqual(usableFileNames(evaluation), ["Music/Album/01 - !!! - First.flac"]);
});

test("upgrades need artist or release evidence but a first copy can still rely on tags", async () => {
  const request = {
    artistName: "The Waves",
    trackName: "Another Night at Sea",
    albumName: "A Different Album",
  };
  const other = result({
    user: "other",
    file: "Music/Other Artist/First Album/06 Another Night at Sea.flac",
  });
  const album = result({
    user: "album",
    file: "Music/A Different Album/06 Another Night at Sea.flac",
  });
  const artist = result({
    user: "artist",
    file: "Music/The Waves/06 Another Night at Sea.flac",
  });
  const results = [other, album, artist];
  assert.ok(usableFileNames(await evaluate(results, request)).includes(requireFixture(other.file)));
  assert.deepEqual(
    usableFileNames(await evaluate(results, request, { upgrade: true })).sort(),
    [album.file, artist.file].sort(),
  );
});

test("a release year beside a single title still identifies its folder during upgrades", async () => {
  const request = {
    artistName: "River Run",
    albumName: "Distant Lights",
    trackName: "Distant Lights",
  };
  const copies = [
    "Distant Lights (2026)",
    "[2026] Distant Lights",
    "Different Artist - 2026 - Distant Lights",
  ].map((folder, i) => result({ user: String(i), file: `Music/${folder}/01 Distant Lights.flac` }));
  const evaluation = await evaluate(copies, request, { upgrade: true });
  assert.deepEqual(
    usableFileNames(evaluation).sort(),
    copies
      .slice(0, 2)
      .map((copy) => copy.file)
      .sort(),
  );
});

test("a title track in another artist's album folder cannot qualify an upgrade by title alone", async () => {
  const request = {
    artistName: "The River Run",
    albumName: "Distant Lights",
    trackName: "Distant Lights",
    durationMs: 496000,
    trackNumber: 1,
    albumTrackCount: 1,
    albumTrackTitles: ["Distant Lights"],
  };
  const copies = [
    "Music/Other Band/Distant Lights/01 Distant Lights.flac",
    "Music/Other Band/Albums/[2023] Distant Lights/11 Distant Lights.flac",
    "@@virtual/Music/Distant Lights (2026)/01 Distant Lights.flac",
    "Music/The River Run/Distant Lights (2026)/01 Distant Lights.flac",
    "Collection/River Run, The/Distant Lights (2026)/01 Distant Lights.flac",
    "Music/Shared Singles/Distant Lights/01 - The River Run - Distant Lights.flac",
  ].map((file, i) => result({ user: String(i), file, length: 500 }));
  const evaluation = await evaluate(copies, request, { upgrade: true });
  assert.deepEqual(
    usableFileNames(evaluation).sort(),
    copies
      .slice(2)
      .map((copy) => copy.file)
      .sort(),
  );
});

test("a sorted artist folder alone cannot vouch for a different release during upgrades", async () => {
  const copy = result({
    user: "peer",
    file: "Music/River Run, The/Studio Album/05 Distant Lights.flac",
  });
  const request = {
    artistName: "The River Run",
    albumName: "Live Sessions",
    trackName: "Distant Lights",
  };
  assert.deepEqual(usableFileNames(await evaluate([copy], request, { upgrade: true })), []);
});

test("a romanized artist with a native alias can appear in either name order on a listing", async () => {
  const copy = result({
    user: "peer",
    file: "Music/Yui Minato/Harbor/02 - Yui Minato - Lantern.flac",
    length: 284,
  });
  const request = {
    artistName: "Minato Yui",
    artistAliases: ["湊結衣"],
    albumName: "Harbor",
    trackName: "Lantern",
    durationMs: 284040,
  };
  assert.deepEqual(usableFileNames(await evaluate([copy], request, { upgrade: true })), [
    copy.file,
  ]);
});

test("scene filenames match single-word, underscore-prefixed, multi-disc, and collab releases", async () => {
  const cases = [
    {
      file: "Releases/Adele - 25/01-adele-hello.flac",
      request: { artistName: "Adele", trackName: "Hello", albumName: "25" },
    },
    {
      file: "Releases/Ella Langley - Dandelion/06_ella_langley_-_be_her.flac",
      request: { artistName: "Ella Langley", trackName: "Be Her", albumName: "Dandelion" },
    },
    {
      file: "Releases/Ella Langley - Dandelion/1-06-ella_langley-be_her.flac",
      request: { artistName: "Ella Langley", trackName: "Be Her", albumName: "Dandelion" },
    },
    {
      file: "Releases/Ella Langley - Dandelion/19-ella_langley_and_morgan_wallen-i_cant_love_you_anymore.flac",
      request: {
        artistName: "Ella Langley",
        trackName: "I Can't Love You Anymore",
        albumName: "Dandelion",
      },
    },
  ];
  for (const { file, request } of cases) {
    assert.deepEqual(
      usableFileNames(await evaluate([result({ user: "peer", file })], request)),
      [file],
      file,
    );
  }
});

test("a repeated title is rejected at the other place only on the first disc (#2635)", async () => {
  for (const [discNumber, rejected] of [
    [1, true],
    [2, false],
  ] as const) {
    const evaluation = await evaluate(
      [
        result({
          user: "albumUser",
          file: "Artist Name\\Album Name (2019)\\04 - Interlude.mp3",
          bitrate: 320,
        }),
      ],
      {
        artistName: "Artist Name",
        trackName: "Interlude",
        albumName: "Album Name",
        releaseYear: "2019",
        artistAliases: [],
        albumTrackTitles: ["Opener", "Interlude", "Middle", "Interlude"],
        trackNumber: 2,
        discNumber,
      },
    );
    const contradictions = evaluation.evaluations[0]?.contradictions ?? [];
    assert.equal(contradictions.includes("sibling-track-index"), rejected, `disc ${discNumber}`);
  }
});
