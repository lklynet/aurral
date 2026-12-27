import * as v from "valibot";
import type { albumQuery, resolveTrack, trackQuery } from "./sourcePipeline.ts";
import type { PLUGIN_SOURCE_PREFIX } from "../plugins/pluginStore.ts";
import type { ReleaseManifest } from "../releaseManifest.ts";
import type { SourceAudioMetadata } from "../trackMatching/postDownloadValidator.ts";

const MAX_RESULTS = 50;
const MAX_FILES = 1000;

const text = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(500));
export const trackResult = v.object({
  id: text,
  title: text,
  artist: text,
  album: v.nullish(v.pipe(v.string(), v.maxLength(500))),
  durationMs: v.nullish(v.pipe(v.number(), v.minValue(0))),
  format: v.nullish(v.pipe(v.string(), v.maxLength(20))),
  bitrate: v.nullish(v.pipe(v.number(), v.minValue(0))),
  data: v.optional(v.unknown()),
});
export const searchResults = v.pipe(v.array(trackResult), v.maxLength(MAX_RESULTS));
const albumResult = v.object({
  id: text,
  title: text,
  artist: text,
  year: v.nullish(v.pipe(v.number(), v.integer())),
  trackCount: v.nullish(v.pipe(v.number(), v.integer(), v.minValue(0))),
  format: v.nullish(v.pipe(v.string(), v.maxLength(20))),
  bitrate: v.nullish(v.pipe(v.number(), v.minValue(0))),
  data: v.optional(v.unknown()),
});
export const albumResults = v.pipe(v.array(albumResult), v.maxLength(MAX_RESULTS));
const pending = v.pipe(v.string(), v.minLength(1), v.maxLength(500));
const filePathText = v.pipe(v.string(), v.minLength(1));
const reviewText = (max: number) => v.pipe(v.string(), v.trim(), v.nonEmpty(), v.maxLength(max));
const reviewResult = v.optional(
  v.pipe(
    v.object({
      reason: reviewText(200),
      details: v.optional(
        v.pipe(
          v.array(v.object({ label: reviewText(80), value: reviewText(200) })),
          v.maxLength(10),
        ),
        [],
      ),
    }),
    v.transform(({ reason, details }) =>
      [reason, details.map(({ label, value }) => `${label}: ${value}`).join(", ")]
        .filter(Boolean)
        .join(" · "),
    ),
  ),
);
export const trackDownloadResult = v.union([
  v.object({ path: filePathText, review: reviewResult }),
  v.object({ pending }),
]);
export type TrackDownloadOutcome =
  | { path: string; sourceMetadata?: SourceAudioMetadata | null; review?: string }
  | { pending: string };
export const albumDownloadResult = v.nullish(v.object({ pending: v.optional(pending) }), {});
export const fileResults = v.nullable(
  v.pipe(
    v.array(v.object({ path: filePathText, size: v.pipe(v.number(), v.minValue(0)) })),
    v.maxLength(MAX_FILES),
  ),
);
export const statusResult = v.object({
  done: v.boolean(),
  path: v.optional(filePathText),
  review: reviewResult,
  filed: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(MAX_FILES))),
});

export type TrackResult = v.InferOutput<typeof trackResult>;
export type AlbumResult = v.InferOutput<typeof albumResult>;

export type TrackQuery = ReturnType<typeof trackQuery>;
export type ResolvedTrack = ReturnType<typeof resolveTrack>;
export type AlbumQuery = Awaited<ReturnType<typeof albumQuery>>;
export type Upgrade = { currentTier: string | null } | null;

// A failure the source expects, like a search that found nothing or a client
// that rejected the download. The pipeline moves on to the next result or
// source. Any other error fails the step, and the queue retries it.
export class DownloadSourceError extends Error {}
export class DownloadFailedError extends DownloadSourceError {}
// The client doesn't list the download. It may only just have accepted it, so
// this counts as a failure from the first regular poll on.
export class DownloadUnlistedError extends DownloadSourceError {}

// The source asks for a break until `retryAt`. Trying another result now would
// only use up more of what it allows.
export class SourceBusyError extends Error {
  readonly retryAt: number;
  readonly waitLimitMs: number;
  constructor(message: string, retryAt: number, waitLimitMs = 6 * 60 * 60 * 1000) {
    super(message);
    this.retryAt = retryAt;
    this.waitLimitMs = waitLimitMs;
  }
}

export const wholePercent = (done: number, total: number) =>
  total > 0 && Number.isFinite(done)
    ? Math.min(100, Math.max(0, Math.floor((100 * done) / total)))
    : null;

export const NATIVE_SOURCE_IDS = ["deemix", "qbittorrent", "tidarr", "usenet", "ytdlp"] as const;

// Plugins and native sources implement this. Aurral matches, judges, stages,
// and files what a source returns, so a source only finds and fetches. A
// source that downloads on its own returns `pending`, and Aurral asks its
// `status` until the download is done. One that files its own downloads,
// like Lidarr, says how many files it `filed`, and Aurral finds them in its
// read-only folders and uses them where they are. An upgrade search names the
// quality the current file has. An album search names the release when
// Aurral knows it. A source without `tracks` serves a track from an album
// download, and an album search for a track names the track. Tracks that
// take one album share its download. One with `albums.files` downloads only
// the files Aurral keeps: `list` is null until the source knows the files,
// and then `keep` names the files to download, every file when Aurral can't
// tell. Manual Search lists what `manualSearch` finds, or `search` without
// one. A source with `manualInput` asks for a line of text in Manual Search,
// and `manualSearch` gets what the person typed. A source that lists its
// downloads in one request has `inFlight`: it names which of the pending ids
// are still downloading, each with its percent downloaded when the source
// knows it, for Activity. Aurral keeps a download's poll parked while its id
// is named, and runs `status` for it once the id isn't named, or when the
// listing fails. A download the source filed itself waits for the Library
// index with its own poll and no `inFlight` call. A source without
// `inFlight`, like every plugin, gets a `status` call per pending id every 15
// seconds. A new download also gets a `status` call after 3, 6 and 12 seconds.
// A download stops when its `signal` aborts. `status` hands a
// finished download over once, into a folder of its own. `staging` is a
// folder in Aurral's staging folder, or an absolute path.
export type DownloadSource = {
  id: (typeof NATIVE_SOURCE_IDS)[number] | `${typeof PLUGIN_SOURCE_PREFIX}${string}`;
  staging: string;
  manualInput?: { label: string; placeholder?: string };
  tracks?: {
    search: (
      track: ResolvedTrack,
      options: { upgrade: Upgrade; denied: ReadonlySet<string>; ephemeral?: boolean },
    ) => Promise<TrackResult[]>;
    manualSearch?: (track: ResolvedTrack, input?: string) => Promise<TrackResult[]>;
    download: (input: {
      result: TrackResult;
      directory: string;
      signal: AbortSignal;
    }) => Promise<TrackDownloadOutcome>;
    cover?: (result: TrackResult) => Promise<{ data: Uint8Array; format: string } | null>;
  };
  albums?: {
    search: (
      album: AlbumQuery,
      options: {
        upgrade: Upgrade;
        track: ResolvedTrack | null;
        denied: ReadonlySet<string>;
        release: ReleaseManifest | null;
      },
    ) => Promise<AlbumResult[]>;
    manualSearch?: (
      album: AlbumQuery,
      track: ResolvedTrack,
      input?: string,
    ) => Promise<AlbumResult[]>;
    download: (input: {
      result: AlbumResult;
      album: AlbumQuery;
      directory: string;
      signal: AbortSignal;
    }) => Promise<v.InferOutput<typeof albumDownloadResult>>;
    files?: {
      list: (id: string) => Promise<v.InferOutput<typeof fileResults>>;
      keep: (input: { id: string; paths: string[]; shared?: boolean }) => Promise<void>;
    };
  };
  status?: (input: {
    id: string;
    directory: string;
    since?: number;
  }) => Promise<v.InferOutput<typeof statusResult>>;
  inFlight?: (ids: string[]) => Promise<ReadonlyMap<string, number | null>>;
  discard?: (id: string) => Promise<void>;
};
