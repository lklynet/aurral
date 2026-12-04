/**
 * This oracle owns Spotify export file classification and artist taste tallying
 * in `lib/spotifyExport.ts`.
 *
 * ```ts
 * isSpotifyExportFile("Streaming_History_Audio_2025.json") // → true
 * tally.add("Streaming_History_Audio_0.json", rows)        // → extended history overrides account history
 * tally.artists()                                          // → sorted by decayed play + liked + followed score
 * ```
 *
 * For every sequence of Spotify export files, `isSpotifyExportFile` matches
 * extended audio history, account music history, and `YourLibrary.json`;
 * duplicate basenames (case-insensitive) are ignored; plays require
 * `msPlayed >= 30_000` and finite timestamp; extended history supersedes
 * account history when present; scores combine half-life decayed plays,
 * `LIKED_TRACK_SCORE` per liked track, and `FOLLOWED_SCORE` per followed
 * artist, rounded to 3 decimals and sorted descending by `(score, plays)`
 * (`lib/spotifyExport.ts`).
 *
 * Limits: account `endTime` uses Spotify's suffixless UTC format
 * (`YYYY-MM-DD HH:MM`).
 */

import fc from "fast-check";
import { differs, oracleProperty, pass, violation, type Observation } from "@tanstack/oracles";
import {
  FOLLOWED_SCORE,
  LIKED_TRACK_SCORE,
  PLAY_HALF_LIFE_MS,
  isSpotifyExportFile,
  spotifyExportTally,
  type SpotifyImportArtist,
} from "../../lib/spotifyExport.ts";

const NOW = Date.UTC(2026, 6, 1, 0, 0, 0);
const DAY_MS = 86_400_000;

function readError(observations: ReadonlyArray<Observation>): string | null {
  const entry = observations.find((o) => o.checkpoint === "error");
  return typeof entry?.value === "string" ? entry.value : null;
}

function readObs<T>(observations: ReadonlyArray<Observation>, checkpoint: string): T | undefined {
  return observations.find((o) => o.checkpoint === checkpoint)?.value as T | undefined;
}

type ExportFile =
  | {
      kind: "extended";
      name: string;
      rows: ReadonlyArray<{ artist: string; ms: number; daysAgo: number }>;
    }
  | {
      kind: "account";
      name: string;
      rows: ReadonlyArray<{ artist: string; ms: number; daysAgo: number }>;
    }
  | {
      kind: "library";
      name: string;
      liked: ReadonlyArray<string>;
      followed: ReadonlyArray<string>;
    }
  | { kind: "other"; name: string };

const ARTISTS = ["Burial", "burial", "Aphex Twin", "Boards of Canada"] as const;

const rowArb = fc.record({
  artist: fc.constantFrom(...ARTISTS),
  ms: fc.constantFrom(0, 29_999, 30_000, 180_000),
  daysAgo: fc.constantFrom(0, 30, 365, 730),
});

const fileArb: fc.Arbitrary<ExportFile> = fc.oneof(
  fc.record({
    kind: fc.constant("extended" as const),
    name: fc.constantFrom(
      "Streaming_History_Audio_2025.json",
      "dir/Streaming_History_Audio_2025.json",
    ),
    rows: fc.array(rowArb, { minLength: 0, maxLength: 5 }),
  }),
  fc.record({
    kind: fc.constant("account" as const),
    name: fc.constantFrom("StreamingHistory_music_0.json", "StreamingHistory0.json"),
    rows: fc.array(rowArb, { minLength: 0, maxLength: 5 }),
  }),
  fc.record({
    kind: fc.constant("library" as const),
    name: fc.constantFrom("YourLibrary.json", "sub/yourlibrary.json"),
    liked: fc.array(fc.constantFrom(...ARTISTS), { minLength: 0, maxLength: 4 }),
    followed: fc.array(fc.constantFrom(...ARTISTS), { minLength: 0, maxLength: 3 }),
  }),
  fc.record({
    kind: fc.constant("other" as const),
    name: fc.constantFrom("ReadMeFirst.pdf", "Playlist1.json"),
  }),
);

function formatAccountTime(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
}

oracleProperty({
  id: "spotify-export-tally",
  owns: ["lib/spotifyExport.ts#isSpotifyExportFile", "lib/spotifyExport.ts#spotifyExportTally"],
  law: {
    statement:
      "For every sequence of Spotify export files, duplicate basenames are ignored, plays require >= 30_000 ms, extended history overrides account history when present, and artist scores combine half-life decayed plays, liked tracks, and followed bonuses sorted descending by (score, plays).",
    authority: "lib/spotifyExport.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits: "Account endTime in suffixless UTC format.",
  },
  histories: {
    arbitrary: fc.array(fileArb, { minLength: 1, maxLength: 5 }),
    runs: 80,
    fixedSeeds: [20261204],
    states: ["extended-overrides-account", "duplicate-filename-ignored", "threshold-30s-enforced"],
    constructed: [
      {
        name: "extended-overrides-account-and-threshold",
        enters: [
          "extended-overrides-account",
          "duplicate-filename-ignored",
          "threshold-30s-enforced",
        ],
        build: (): ReadonlyArray<ExportFile> => [
          {
            kind: "account",
            name: "StreamingHistory_music_0.json",
            rows: [{ artist: "Aphex Twin", ms: 180_000, daysAgo: 0 }],
          },
          {
            kind: "extended",
            name: "Streaming_History_Audio_2025.json",
            rows: [
              { artist: "Burial", ms: 30_000, daysAgo: 0 },
              { artist: "Burial", ms: 29_999, daysAgo: 0 },
            ],
          },
          {
            kind: "extended",
            name: "dir/Streaming_History_Audio_2025.json",
            rows: [{ artist: "Boards of Canada", ms: 180_000, daysAgo: 0 }],
          },
          {
            kind: "library",
            name: "YourLibrary.json",
            liked: ["Burial"],
            followed: ["Burial"],
          },
        ],
      },
    ],
  },
  model: (files) => {
    const seen = new Set<string>();
    const ext = new Map<string, Array<{ artist: string; playedAt: number }>>();
    const acc = new Map<string, Array<{ artist: string; playedAt: number }>>();
    const liked = new Map<string, { name: string; count: number }>();
    const followed = new Map<string, string>();
    const accepted: Array<boolean> = [];

    for (const f of files) {
      const base = (f.name.split(/[\\/]/).pop() ?? "").toLowerCase();
      if (f.kind === "other" || seen.has(base)) {
        accepted.push(false);
        continue;
      }
      seen.add(base);
      accepted.push(true);
      if (f.kind === "extended" || f.kind === "account") {
        const list = f.rows
          .filter((r) => r.ms >= 30_000)
          .map((r) => ({ artist: r.artist, playedAt: NOW - r.daysAgo * DAY_MS }));
        (f.kind === "extended" ? ext : acc).set(base, list);
      } else {
        for (const a of f.liked) {
          const k = a.toLowerCase();
          const cur = liked.get(k) ?? { name: a, count: 0 };
          cur.count += 1;
          liked.set(k, cur);
        }
        for (const a of f.followed) {
          followed.set(a.toLowerCase(), a);
        }
      }
    }

    const map = new Map<string, SpotifyImportArtist>();
    const ensure = (name: string) => {
      const k = name.toLowerCase();
      let item = map.get(k);
      if (!item) {
        item = {
          name,
          plays: 0,
          score: 0,
          likedTracks: 0,
          followed: false,
          firstPlayedAt: null,
          lastPlayedAt: null,
        };
        map.set(k, item);
      }
      return item;
    };
    const active = ext.size > 0 ? ext : acc;
    for (const plays of active.values()) {
      for (const p of plays) {
        const a = ensure(p.artist);
        a.plays += 1;
        a.score += 0.5 ** (Math.max(0, NOW - p.playedAt) / PLAY_HALF_LIFE_MS);
        a.firstPlayedAt = Math.min(a.firstPlayedAt ?? p.playedAt, p.playedAt);
        a.lastPlayedAt = Math.max(a.lastPlayedAt ?? p.playedAt, p.playedAt);
      }
    }
    for (const { name, count } of liked.values()) {
      const a = ensure(name);
      a.likedTracks = count;
      a.score += count * LIKED_TRACK_SCORE;
    }
    for (const name of followed.values()) {
      const a = ensure(name);
      a.followed = true;
      a.score += FOLLOWED_SCORE;
    }
    const artists = [...map.values()]
      .map((a) => ({ ...a, score: Math.round(a.score * 1000) / 1000 }))
      .sort((a, b) => b.score - a.score || b.plays - a.plays);
    return { accepted, artists };
  },
  reached: (files) => {
    const states: Array<string> = [];
    const hasExt = files.some((f) => f.kind === "extended");
    const hasAcc = files.some((f) => f.kind === "account");
    if (hasExt && hasAcc) states.push("extended-overrides-account");
    const bases = files.map((f) => (f.name.split(/[\\/]/).pop() ?? "").toLowerCase());
    if (new Set(bases).size < bases.length) states.push("duplicate-filename-ignored");
    if (
      files.some(
        (f) =>
          (f.kind === "extended" || f.kind === "account") && f.rows.some((r) => r.ms === 29_999),
      )
    ) {
      states.push("threshold-30s-enforced");
    }
    return states;
  },
  driver: (files, observe) => {
    try {
      const tally = spotifyExportTally(NOW);
      const accepted: Array<boolean> = [];
      for (const f of files) {
        isSpotifyExportFile(f.name);
        if (f.kind === "extended") {
          accepted.push(
            tally.add(
              f.name,
              f.rows.map((r) => ({
                master_metadata_album_artist_name: r.artist,
                ms_played: r.ms,
                ts: new Date(NOW - r.daysAgo * DAY_MS).toISOString(),
              })),
            ),
          );
        } else if (f.kind === "account") {
          accepted.push(
            tally.add(
              f.name,
              f.rows.map((r) => ({
                artistName: r.artist,
                msPlayed: r.ms,
                endTime: formatAccountTime(NOW - r.daysAgo * DAY_MS),
              })),
            ),
          );
        } else if (f.kind === "library") {
          accepted.push(
            tally.add(f.name, {
              tracks: f.liked.map((artist) => ({ artist })),
              artists: f.followed.map((name) => ({ name })),
            }),
          );
        } else {
          accepted.push(tally.add(f.name, []));
        }
      }
      observe("out", { accepted, artists: tally.artists() });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_files, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "spotify-export");
    return differs("out", "spotify-export", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "wrong-score-rejected",
      law: "spotify-export",
      history: { constructed: "extended-overrides-account-and-threshold" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out" && obs.value && typeof obs.value === "object"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), artists: [] } }
            : obs,
        ),
    },
  ],
});
