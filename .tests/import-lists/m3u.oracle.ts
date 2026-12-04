/**
 * This oracle owns M3U playlist parsing in `lib/m3u.ts#parseM3u`, checked on
 * generated M3U documents combining headers, `#EXTINF`, `#EXTART`, `#EXTALB`,
 * escapes, `file://` URIs, folder layouts, and duplicate entries.
 *
 * ```ts
 * parseM3u("#EXTINF:215,Roygbiv\n/music/Boards of Canada/Album/05.flac")
 * // → artist "Boards of Canada", track "Roygbiv", album "Album", durationMs 215000
 * parseM3u("../Album/01 Track.flac")                  // → skipped: 1 (never artist "..")
 * parseM3u("file://localhost/music/A/B/01 Song.flac") // → path "/music/A/B/01 Song.flac"
 * ```
 *
 * Why did relative M3U exports invent artist `".."` or `"C:"` and drop titles?
 * `fromPath` kept `.`, `..`, and Windows drive roots in the folder list before
 * indexing `at(-3)`, `displayTitle` ignored title-only `#EXTINF` lines unless
 * `#EXTART` was present, `decodePath` kept `localhost` as a directory segment
 * on `file://localhost/...`, and `seconds > 0` checked before rounding to ms.
 *
 * Three moving parts govern the contract: pending per-entry metadata (`#EXTINF`,
 * `#EXTART`, `#EXTALB`, reset after every location line even when skipped),
 * name resolution (explicit tags -> `#EXTINF` split or full title -> cleaned
 * folder `Artist/Album/Track` or `Artist - Title.ext` filename), and
 * case-insensitive `(artistName, trackName)` deduplication where every
 * location line lands in either `tracks` or `skipped` exactly once.
 *
 * For every M3U document, UTF-8 BOM is stripped, `\r\n` and `\n` work equally,
 * non-empty `#PLAYLIST:` updates `name` (empty preserves earlier `name`),
 * `#EXTINF` sets `durationMs` to `Math.round(seconds * 1000)` when finite and
 * `> 0` (else `null`), and pending entry metadata resets after every location
 * line including skipped ones (`.tests/import-lists/m3u.test.ts`; Decision by
 * Lee (GitHub lklynet) via Sol review, 2026-12-04).
 *
 * For every entry, `artistName` resolves `#EXTART` -> `#EXTINF` artist ->
 * cleaned folder artist; `trackName` resolves `#EXTINF` title (keeping full
 * display text when `#EXTART` differs or display has no `" - "`) -> filename
 * title with track number stripped; `albumName` resolves `#EXTALB` -> cleaned
 * folder album -> `null`. Cleaning strips `.`, resolves `..`, and drops
 * leading Windows drive roots (`C:`), so none ever becomes an artist or album.
 * Entries missing artist or track are skipped (`.tests/import-lists/m3u.test.ts`;
 * Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04).
 *
 * For every named (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`) and numeric
 * Unicode scalar escape (`>= U+0020`, non-surrogate, `<= U+10FFFF`), names
 * decode once without double-unescaping while raw `path` stays untouched;
 * local POSIX `file://` and `file://localhost/` URIs decode to `/...` paths
 * and relative, Windows, or HTTP locations set `path: null`
 * (`.tests/import-lists/m3u.test.ts`; Decision by Lee (GitHub lklynet) via Sol
 * review, 2026-12-04).
 *
 * For every playlist, case-insensitive `(artistName, trackName)` deduplication
 * keeps the first occurrence in order, and `tracks.length + skipped` equals
 * the exact number of non-empty non-comment location lines
 * (`.tests/import-lists/m3u.test.ts`).
 *
 * The model parses the structured entry list directly without calling
 * `lib/m3u.ts`. Limits: non-local `file://host/...` URIs and malformed
 * percent-escapes in `file://` URIs are outside this oracle's domain.
 */

import fc from "fast-check";
import { differs, oracleProperty, pass, violation, type Observation } from "@tanstack/oracles";
import { parseM3u, type M3uTrack } from "../../lib/m3u.ts";

type M3uLocation =
  | { kind: "posix-full"; artist: string; album: string; file: string }
  | {
      kind: "file-uri";
      host: "" | "localhost" | "localhost-server";
      artist: string;
      album: string;
      file: string;
    }
  | { kind: "relative-dots"; dots: ".." | "."; album: string; file: string }
  | { kind: "windows-drive"; folder: string; file: string }
  | { kind: "flat-file"; file: string }
  | { kind: "http-url"; url: string };

type M3uEntry = {
  extinfSeconds: number | null;
  extinfDisplay: string | null;
  extart: string | null;
  extalb: string | null;
  quoted: boolean;
  location: M3uLocation;
};

type M3uDocument = {
  bom: boolean;
  crlf: boolean;
  playlistNames: ReadonlyArray<string>;
  entries: ReadonlyArray<M3uEntry>;
};

const NAMES = [
  "Boards of Canada",
  "Aphex Twin",
  "Burial",
  "Wilco",
  "Maddie &amp; Tae",
  "Dan &#x26; Shay",
] as const;

const ALBUMS = ["Untrue", "Syro", "Start Here", "Love &#x26; War"] as const;

const FILES = [
  "05 Roygbiv.flac",
  "01 - Archangel.mp3",
  "1-02 Windowlicker.flac",
  "05.flac",
  "Burial - Near Dark.mp3",
  "untitled.mp3",
  "01 - Can&#39;t &lt;3.mp3",
] as const;

const DISPLAYS = [
  null,
  "Boards of Canada - Roygbiv",
  "boards of canada - roygbiv",
  "Roygbiv",
  "Love - Part II",
  "Wilco - Jesus, Etc.",
  "Die from a &quot;Broken&quot; Heart",
  "Q&A &lt3 &#10; &#55296; &#1114112;",
] as const;

const PLAYLIST_TITLES = ["Road Trip", "Rock &amp; Roll", ""] as const;

function readError(observations: ReadonlyArray<Observation>): string | null {
  const entry = observations.find((o) => o.checkpoint === "error");
  return typeof entry?.value === "string" ? entry.value : null;
}

function readObs<T>(observations: ReadonlyArray<Observation>, checkpoint: string): T | undefined {
  return observations.find((o) => o.checkpoint === checkpoint)?.value as T | undefined;
}

// --- Pure reference model (independent of lib/m3u.ts) ---

const MODEL_ESCAPES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function modelUnescape(text: string): string {
  return text.replace(
    /&(?:(amp|lt|gt|quot|apos)|#(\d+)|#[xX]([\da-fA-F]+));/g,
    (match, name?: string, dec?: string, hex?: string) => {
      if (name) return MODEL_ESCAPES[name] ?? match;
      const code = Number(hex ? `0x${hex}` : dec);
      const ok = code >= 0x20 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
      return ok ? String.fromCodePoint(code) : match;
    },
  );
}

function modelSplitDisplay(display: string) {
  const idx = display.indexOf(" - ");
  if (idx <= 0) return null;
  const artistName = display.slice(0, idx).trim();
  const trackName = display.slice(idx + 3).trim();
  return artistName && trackName ? { artistName, trackName } : null;
}

function modelStripTrackNum(base: string): string {
  return base.replace(/^(?:\d{1,2}[-.])?\d{1,3}\s*(?:[-._]\s*|\s+)/, "").trim() || base;
}

function renderLocation(loc: M3uLocation): string {
  switch (loc.kind) {
    case "posix-full":
      return `/music/${loc.artist}/${loc.album}/${loc.file}`;
    case "file-uri": {
      const enc = (s: string) => encodeURIComponent(s);
      return `file://${loc.host}/music/${enc(loc.artist)}/${enc(loc.album)}/${enc(loc.file)}`;
    }
    case "relative-dots":
      return `${loc.dots}/${loc.album}/${loc.file}`;
    case "windows-drive":
      return `C:\\${loc.folder}\\${loc.file}`;
    case "flat-file":
      return loc.file;
    case "http-url":
      return loc.url;
  }
}

function renderDocument(doc: M3uDocument): string {
  const lines: Array<string> = [doc.bom ? "\uFEFF#EXTM3U" : "#EXTM3U"];
  for (const title of doc.playlistNames) {
    lines.push(`#PLAYLIST:${title}`);
  }
  for (const entry of doc.entries) {
    if (entry.extinfSeconds !== null) {
      lines.push(`#EXTINF:${entry.extinfSeconds},${entry.extinfDisplay ?? ""}`);
    }
    if (entry.extart !== null) lines.push(`#EXTART:${entry.extart}`);
    if (entry.extalb !== null) lines.push(`#EXTALB:${entry.extalb}`);
    const loc = renderLocation(entry.location);
    lines.push(entry.quoted ? `"${loc}"` : loc);
  }
  return lines.join(doc.crlf ? "\r\n" : "\n");
}

function modelLocationInfo(loc: M3uLocation): {
  artistName: string | null;
  albumName: string | null;
  trackName: string | null;
  path: string | null;
} {
  if (loc.kind === "http-url") {
    return { artistName: null, albumName: null, trackName: null, path: null };
  }
  const cleanBase = (file: string) => {
    const raw = modelUnescape(file)
      .replace(/\.[a-z0-9]{2,5}$/i, "")
      .trim();
    return raw ? modelStripTrackNum(raw) : null;
  };
  if (loc.kind === "posix-full" || loc.kind === "file-uri") {
    const artist = modelUnescape(loc.artist);
    const album = modelUnescape(loc.album);
    const title = cleanBase(loc.file);
    const named = title ? modelSplitDisplay(title) : null;
    const hostPrefix =
      loc.kind === "file-uri" && loc.host !== "" && loc.host !== "localhost" ? `/${loc.host}` : "";
    const rawPath = `${hostPrefix}/music/${loc.artist}/${loc.album}/${loc.file}`;
    if (named && named.artistName.toLowerCase() === artist.toLowerCase()) {
      return {
        artistName: named.artistName,
        albumName: album,
        trackName: named.trackName,
        path: rawPath,
      };
    }
    return { artistName: artist, albumName: album, trackName: title, path: rawPath };
  }
  // relative-dots, windows-drive, flat-file: never invent artist from "." / ".." / "C:"
  const title = cleanBase(loc.file);
  const named = title ? modelSplitDisplay(title) : null;
  if (named) {
    return {
      artistName: named.artistName,
      albumName: null,
      trackName: named.trackName,
      path: null,
    };
  }
  return { artistName: null, albumName: null, trackName: title, path: null };
}

function runModel(doc: M3uDocument): {
  name: string | null;
  tracks: Array<M3uTrack>;
  skipped: number;
  reached: Set<string>;
} {
  const reached = new Set<string>();
  let name: string | null = null;
  for (const title of doc.playlistNames) {
    const unescaped = modelUnescape(title).trim();
    if (unescaped) name = unescaped;
    else if (name !== null) reached.add("empty-playlist-preserves-name");
  }

  const tracks: Array<M3uTrack> = [];
  const seen = new Set<string>();
  let skipped = 0;

  for (const entry of doc.entries) {
    const durationMs =
      entry.extinfSeconds !== null
        ? (() => {
            const ms = Math.round(entry.extinfSeconds * 1000);
            if (entry.extinfSeconds > 0 && ms === 0) reached.add("sub-ms-duration-null");
            return Number.isFinite(ms) && ms > 0 ? ms : null;
          })()
        : null;
    const displayRaw =
      entry.extinfSeconds !== null ? modelUnescape(entry.extinfDisplay ?? "").trim() : undefined;
    const extart = entry.extart !== null ? modelUnescape(entry.extart).trim() : undefined;
    const extalb = entry.extalb !== null ? modelUnescape(entry.extalb).trim() : undefined;

    const pathInfo = modelLocationInfo(entry.location);
    if (entry.location.kind === "relative-dots") reached.add("relative-dots-path");
    if (entry.location.kind === "windows-drive") reached.add("windows-drive-path");
    if (entry.location.kind === "file-uri" && entry.location.host === "localhost")
      reached.add("file-localhost-uri");

    const split = displayRaw ? modelSplitDisplay(displayRaw) : null;
    const artistName = extart || split?.artistName || pathInfo.artistName || null;

    let displayTitle: string | undefined;
    if (displayRaw) {
      if (!split) {
        displayTitle = displayRaw;
        if (!extart && pathInfo.artistName) reached.add("title-only-extinf-with-folder-artist");
      } else if (extart && split.artistName.toLowerCase() !== extart.toLowerCase()) {
        displayTitle = displayRaw;
      } else {
        displayTitle = split.trackName;
      }
    }
    const trackName = displayTitle || pathInfo.trackName || null;
    if (extart && !displayRaw && entry.location.kind === "flat-file" && trackName) {
      reached.add("extart-with-plain-filename");
    }

    if (!artistName || !trackName) {
      skipped += 1;
      reached.add("skipped-unnamable");
      continue;
    }

    const key = `${artistName.toLowerCase()}\u0000${trackName.toLowerCase()}`;
    if (seen.has(key)) {
      skipped += 1;
      reached.add("skipped-duplicate");
      continue;
    }
    seen.add(key);
    tracks.push({
      artistName,
      trackName,
      albumName: extalb || pathInfo.albumName || null,
      durationMs,
      path: pathInfo.path,
    });
  }

  return { name, tracks, skipped, reached };
}

const locationArb: fc.Arbitrary<M3uLocation> = fc.oneof(
  fc.record({
    kind: fc.constant("posix-full" as const),
    artist: fc.constantFrom(...NAMES),
    album: fc.constantFrom(...ALBUMS),
    file: fc.constantFrom(...FILES),
  }),
  fc.record({
    kind: fc.constant("file-uri" as const),
    host: fc.constantFrom("" as const, "localhost" as const, "localhost-server" as const),
    artist: fc.constantFrom(...NAMES),
    album: fc.constantFrom(...ALBUMS),
    file: fc.constantFrom(...FILES),
  }),
  fc.record({
    kind: fc.constant("relative-dots" as const),
    dots: fc.constantFrom(".." as const, "." as const),
    album: fc.constantFrom(...ALBUMS),
    file: fc.constantFrom(...FILES),
  }),
  fc.record({
    kind: fc.constant("windows-drive" as const),
    folder: fc.constantFrom("Music", "Downloads"),
    file: fc.constantFrom(...FILES),
  }),
  fc.record({
    kind: fc.constant("flat-file" as const),
    file: fc.constantFrom(...FILES),
  }),
  fc.record({
    kind: fc.constant("http-url" as const),
    url: fc.constantFrom("https://stream.example/radio", "http://example.com/live.mp3"),
  }),
);

const entryArb: fc.Arbitrary<M3uEntry> = fc.record({
  extinfSeconds: fc.constantFrom(null, -1, 0, 0.0001, 180, 215.4),
  extinfDisplay: fc.constantFrom(...DISPLAYS),
  extart: fc.constantFrom(null, ...NAMES),
  extalb: fc.constantFrom(null, ...ALBUMS),
  quoted: fc.boolean(),
  location: locationArb,
});

const docArb: fc.Arbitrary<M3uDocument> = fc.record({
  bom: fc.boolean(),
  crlf: fc.boolean(),
  playlistNames: fc.array(fc.constantFrom(...PLAYLIST_TITLES), { minLength: 0, maxLength: 3 }),
  entries: fc.array(entryArb, { minLength: 1, maxLength: 6 }),
});

oracleProperty({
  id: "m3u-parse-contract",
  owns: ["lib/m3u.ts#parseM3u"],
  law: {
    statement:
      "For every M3U document, parseM3u resolves playlist name, positive rounded durationMs, artist/track/album names (using title-only EXTINF and EXTART+plain-filename without inventing artists from '.', '..', or Windows drives), single-pass escapes, POSIX and file://localhost/ paths, and case-insensitive deduplication with tracks.length + skipped equal to location count.",
    authority:
      ".tests/import-lists/m3u.test.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits: "Local POSIX file:// URIs and valid percent-encoding.",
  },
  histories: {
    arbitrary: docArb,
    runs: 100,
    fixedSeeds: [20261204],
    states: [
      "relative-dots-path",
      "windows-drive-path",
      "file-localhost-uri",
      "title-only-extinf-with-folder-artist",
      "extart-with-plain-filename",
      "sub-ms-duration-null",
      "skipped-unnamable",
      "skipped-duplicate",
      "empty-playlist-preserves-name",
    ],
    constructed: [
      {
        name: "relative-dots-and-windows-drive-never-invent-artist",
        enters: ["relative-dots-path", "windows-drive-path", "skipped-unnamable"],
        build: (): M3uDocument => ({
          bom: false,
          crlf: false,
          playlistNames: [],
          entries: [
            {
              extinfSeconds: null,
              extinfDisplay: null,
              extart: null,
              extalb: null,
              quoted: false,
              location: {
                kind: "relative-dots",
                dots: "..",
                album: "Untrue",
                file: "01 - Archangel.mp3",
              },
            },
            {
              extinfSeconds: null,
              extinfDisplay: null,
              extart: null,
              extalb: null,
              quoted: false,
              location: { kind: "windows-drive", folder: "Music", file: "05 Roygbiv.flac" },
            },
          ],
        }),
      },
      {
        name: "title-only-extinf-and-localhost-uri-and-sub-ms",
        enters: [
          "title-only-extinf-with-folder-artist",
          "file-localhost-uri",
          "sub-ms-duration-null",
          "extart-with-plain-filename",
          "empty-playlist-preserves-name",
        ],
        build: (): M3uDocument => ({
          bom: true,
          crlf: true,
          playlistNames: ["Rock &amp; Roll", ""],
          entries: [
            {
              extinfSeconds: 215.4,
              extinfDisplay: "Roygbiv",
              extart: null,
              extalb: null,
              quoted: false,
              location: {
                kind: "file-uri",
                host: "localhost",
                artist: "Boards of Canada",
                album: "Untrue",
                file: "05.flac",
              },
            },
            {
              extinfSeconds: 0.0001,
              extinfDisplay: "Boards of Canada - Roygbiv",
              extart: null,
              extalb: null,
              quoted: false,
              location: { kind: "flat-file", file: "untitled.mp3" },
            },
            {
              extinfSeconds: null,
              extinfDisplay: null,
              extart: "Aphex Twin",
              extalb: null,
              quoted: false,
              location: { kind: "flat-file", file: "1-02 Windowlicker.flac" },
            },
          ],
        }),
      },
      {
        name: "case-insensitive-dedupe",
        enters: ["skipped-duplicate"],
        build: (): M3uDocument => ({
          bom: false,
          crlf: false,
          playlistNames: ["Road Trip"],
          entries: [
            {
              extinfSeconds: 180,
              extinfDisplay: "Boards of Canada - Roygbiv",
              extart: null,
              extalb: null,
              quoted: false,
              location: { kind: "flat-file", file: "untitled.mp3" },
            },
            {
              extinfSeconds: 180,
              extinfDisplay: "boards of canada - roygbiv",
              extart: null,
              extalb: null,
              quoted: true,
              location: { kind: "flat-file", file: "untitled.mp3" },
            },
          ],
        }),
      },
    ],
  },
  model: (doc) => runModel(doc),
  reached: (_doc, _trace, expected) => [...expected.reached],
  driver: (doc, observe) => {
    try {
      const parsed = parseM3u(renderDocument(doc));
      observe("out", {
        name: parsed.name,
        tracks: parsed.tracks,
        skipped: parsed.skipped,
        totalAccounted: parsed.tracks.length + parsed.skipped,
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (doc, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "m3u-parse");
    return (
      differs("out", "m3u-parse", readObs(observations, "out"), {
        name: expected.name,
        tracks: expected.tracks,
        skipped: expected.skipped,
        totalAccounted: doc.entries.length,
      }) ?? pass
    );
  },
  calibrations: [
    {
      name: "wrong-skipped-rejected",
      law: "m3u-parse",
      history: { constructed: "case-insensitive-dedupe" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out" && obs.value && typeof obs.value === "object"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), skipped: 0 } }
            : obs,
        ),
    },
  ],
});
