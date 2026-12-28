// Soulseek search-query construction and result grouping.
//
// This module owns everything about *finding* Soulseek content: query tiers,
// artist wildcard bypasses for banned-word filters, and grouping search hits
// into release folders. Identity scoring lives in the shared trackMatching
// engine.

import { getYear } from "../providers/metadataRanking.ts";
import { getFileExtension, getPathParts } from "../trackMatching/candidateNormalizer.ts";
import { coreAlbumTitle } from "../trackMatching/titleText.ts";
import { isVariousArtistsCredit } from "../../../lib/artistCredit.ts";

export interface TrackSearchContext {
  artistName?: string | null;
  albumName?: string | null;
  trackName?: string | null;
  artistAliases?: string[] | null;
  albumAliases?: string[] | null;
  titleAliases?: string[] | null;
  compilation?: boolean;
  releaseYear?: string | number | null;
}

export interface SoulseekSearchItem {
  user?: string | null;
  file?: string | null;
  size?: number;
  slots?: number;
  speed?: number;
  queueLength?: number;
  bitRate?: number | null;
  bitrate?: number | null;
  bitDepth?: number | null;
  sampleRate?: number | null;
  length?: number | null;
  extension?: string | null;
  locked?: boolean;
  isLocked?: boolean;
}

interface SoulseekListing {
  user?: unknown;
  file?: unknown;
  locked?: unknown;
  isLocked?: unknown;
}

export interface SoulseekFolder<Item extends SoulseekListing = SoulseekSearchItem> {
  key: string;
  user: string;
  directoryPath: string;
  parts: string[];
  files: Item[];
  audioFiles: Item[];
}

interface SearchTier {
  name: string;
  queries: string[];
  // Wildcarding the artist words dodges slskd's banned-word filter, so it only
  // helps when a plain query came back empty. See shouldTryBypassQuery.
  bypass?: boolean;
}

type ResolvedSearchContext = ReturnType<typeof readTrackSearchContext>;

export const bypassBannedArtistTerm = (name: string | null | undefined) =>
  String(name || "")
    .trim()
    .split(/\s+/)
    .map((word) => (word.startsWith("*") || word.length < 3 ? word : `*${word.slice(1)}`))
    .join(" ");

function stripParenthetical(value: string) {
  return String(value || "")
    .replace(/\(.*?\)|\[.*?\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const tidy = (value: string) => value.replace(/\s+/g, " ").trim();

export function stripReleaseTypeSuffix(value: string | null | undefined) {
  const text = String(value || "").trim();
  const stripped = text
    .replace(/\s+(?:-|–|—)\s+(?:single|ep|album)\s*$/i, "")
    .replace(/\s+[[(](?:single|ep|album)[)\]]\s*$/i, "");
  return tidy(stripped) || text;
}

export function stripVersionSuffix(value: string | null | undefined) {
  const text = String(value || "").trim();
  const stripped = text.replace(
    /\s+(?:-|–|—)\s+[^-–—]*\b(?:mix|edit|version|remaster(?:ed)?|radio|extended|instrumental|acoustic|live|demo|mono|stereo)\b[^-–—]*$/i,
    "",
  );
  return tidy(stripped) || text;
}

function uniqueQueries(values: Array<string | null | undefined>, limit = 12) {
  const queries = new Map<string, string>();
  for (const value of values) {
    const query = tidy(String(value || ""));
    if (query && !queries.has(query.toLowerCase())) queries.set(query.toLowerCase(), query);
  }
  return [...queries.values()].slice(0, limit);
}

function buildTrackQueryVariants(trackName: string | null | undefined) {
  const raw = String(trackName || "").trim();
  const parts = raw.includes("/") ? raw.split("/").map(stripParenthetical) : [];
  return uniqueQueries([raw, stripParenthetical(raw), stripVersionSuffix(raw), ...parts]);
}

// Soulseek splits file paths into words at every character that is not a
// letter or digit and matches whole words, so "Pepper's" is found as
// "Pepper s" and never as "Peppers", and "Film: Part" never matches at all.
function soulseekQueryText(value: string | null | undefined) {
  return String(value || "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const VOLUME_PATTERN = /\b(vol(?:ume)?\.?)\s*(\d{1,2}|[ivx]{1,4})\b/iu;
const ROMAN_NUMERALS = "i ii iii iv v vi vii viii ix x xi xii xiii xiv xv".split(" ");

// "Vol. 2" is also written "Volume II"; folders use either.
function volumeVariant(value: string | null | undefined) {
  const match = VOLUME_PATTERN.exec(String(value || ""));
  if (!match) return "";
  const number = (match[2] ?? "").toLowerCase();
  const arabic = /^\d+$/.test(number) ? Number(number) : ROMAN_NUMERALS.indexOf(number) + 1;
  const roman = ROMAN_NUMERALS[arabic - 1];
  if (!roman) return "";
  const replacement = /^\d+$/.test(number) ? `Volume ${roman.toUpperCase()}` : `Vol ${arabic}`;
  return String(value).replace(match[0], replacement);
}

// A compilation track's job names the track's own artist as its first alias.
export function trackSearchArtist(track: {
  artistName?: string | null;
  artistAliases?: string[] | null;
}) {
  const artistName = String(track.artistName || "").trim();
  if (!isVariousArtistsCredit(artistName)) return artistName;
  return (track.artistAliases || []).find((alias) => !isVariousArtistsCredit(alias))?.trim() || "";
}

function sameWords(left: string, right: string | null | undefined) {
  return Boolean(left) && left.toLowerCase() === String(right || "").toLowerCase();
}

function readAlbumAliases(aliases: string[] | null | undefined, albumName: string) {
  return uniqueQueries((aliases || []).map(stripReleaseTypeSuffix).map(soulseekQueryText)).filter(
    (alias) => !sameWords(alias, albumName),
  );
}

function readTitleAliases(aliases: string[] | null | undefined, trackVariants: string[]) {
  return uniqueQueries(
    (aliases || []).flatMap(buildTrackQueryVariants).map(soulseekQueryText),
  ).filter((alias) => !trackVariants.some((variant) => sameWords(variant, alias)));
}

function readTrackSearchContext(context: TrackSearchContext) {
  const rawArtist = String(context.artistName || "").trim();
  const compilation = context.compilation === true || isVariousArtistsCredit(rawArtist);
  const rawAlbum = stripReleaseTypeSuffix(context.albumName);
  const artistName = compilation ? "" : soulseekQueryText(rawArtist);
  const albumName = soulseekQueryText(rawAlbum);
  const coreAlbum = soulseekQueryText(coreAlbumTitle(rawAlbum));
  const albumVariant = soulseekQueryText(volumeVariant(coreAlbumTitle(rawAlbum)));
  const aliases = (context.artistAliases || [])
    .filter((alias) => !isVariousArtistsCredit(alias))
    .map(soulseekQueryText)
    .filter((alias) => alias && !sameWords(alias, artistName));
  const trackVariants = uniqueQueries(
    buildTrackQueryVariants(context.trackName).map(soulseekQueryText),
  );
  const albumAliases = readAlbumAliases(context.albumAliases, albumName);
  const titleAliases = readTitleAliases(context.titleAliases, trackVariants);
  return {
    artistName,
    // A compilation track's job names the track's own artist as an alias.
    trackArtist: compilation ? aliases[0] || "" : artistName,
    albumName,
    albumAliases,
    coreAlbumName: sameWords(coreAlbum, albumName) ? "" : coreAlbum,
    albumVariant: sameWords(albumVariant, albumName) ? "" : albumVariant,
    alias: compilation ? "" : aliases.find((alias) => alias.length >= 4) || "",
    releaseYear: getYear(context.releaseYear),
    selfTitled: sameWords(artistName, albumName),
    shortAlbum: albumName.length > 0 && albumName.length < 4,
    trackVariants,
    titleAliases,
  };
}

function joinSearchParts(...parts: Array<string | null | undefined>) {
  return uniqueQueries(parts).join(" ");
}

// "Artist Album". A self-titled album is "Artist Year" because "Weezer
// Weezer" lists every Weezer song; a short title such as "21" takes the year
// to stay specific. Many folders leave the year out, so a short title is
// also asked without it.
function artistAlbumQuery(
  ctx: ResolvedSearchContext,
  artistName = ctx.artistName,
  { year = true } = {},
) {
  if (!artistName || !ctx.albumName) return "";
  if (ctx.selfTitled) {
    return year ? joinSearchParts(artistName, ctx.releaseYear) : "";
  }
  return joinSearchParts(
    artistName,
    ctx.albumName,
    year && ctx.shortAlbum ? ctx.releaseYear : null,
  );
}

function albumAloneQueries(ctx: ResolvedSearchContext) {
  if (ctx.selfTitled) return [];
  const base = ctx.albumName && !ctx.shortAlbum ? [ctx.albumName] : [];
  return [...base, ...ctx.albumAliases.filter((alias) => alias.length >= 4)];
}

function alternateAlbumQueries(ctx: ResolvedSearchContext) {
  return ctx.albumAliases.map((alias) =>
    ctx.artistName && !sameWords(ctx.artistName, alias)
      ? joinSearchParts(ctx.artistName, alias)
      : alias,
  );
}

function alternateTrackQueries(ctx: ResolvedSearchContext) {
  return ctx.trackArtist
    ? ctx.titleAliases.slice(0, 3).map((alias) => joinSearchParts(ctx.trackArtist, alias))
    : [];
}

// Keeps each query once, in the first tier that asks it, and numbers the
// remaining tiers in order.
function orderTiers(tiers: SearchTier[]) {
  const seen = new Set<string>();
  const isNew = (query: string) => {
    const key = query.toLowerCase();
    if (seen.has(key) || !query.split(" ").some((word) => word.length > 1)) return false;
    seen.add(key);
    return true;
  };
  return tiers
    .map((tier) => ({ ...tier, queries: tier.queries.filter(isNew) }))
    .filter((tier) => tier.queries.length > 0)
    .map((tier, index) => ({ tier: index, ...tier }));
}

function releaseFallbackTiers(ctx: ResolvedSearchContext) {
  const wildcardArtist = bypassBannedArtistTerm(ctx.artistName);
  const wildcard = wildcardArtist !== ctx.artistName;
  return [
    {
      name: "album_without_year",
      queries: [artistAlbumQuery(ctx, ctx.artistName, { year: false })],
    },
    {
      name: "core_album",
      queries: [
        ctx.artistName && ctx.coreAlbumName
          ? joinSearchParts(ctx.artistName, ctx.coreAlbumName)
          : ctx.coreAlbumName,
      ],
    },
    {
      name: "volume_variant",
      queries: [ctx.albumVariant ? joinSearchParts(ctx.artistName, ctx.albumVariant) : ""],
    },
    {
      name: "wildcard_album",
      bypass: true,
      queries: wildcard
        ? [
            artistAlbumQuery(ctx, wildcardArtist),
            artistAlbumQuery(ctx, wildcardArtist, { year: false }),
          ]
        : [],
    },
    { name: "alias_album", queries: [artistAlbumQuery(ctx, ctx.alias)] },
  ];
}

// A whole-release grab needs results that list the album folder, so it
// searches for the album alone and never for one of its track titles. A
// compilation is searched without "Various Artists", which folder names
// rarely contain. A self-titled album falls back to the artist alone, the
// broadest query, last.
export function buildAlbumSearchTiers(context: TrackSearchContext) {
  const ctx = readTrackSearchContext(context);
  return orderTiers([
    {
      name: "base_album",
      queries: [artistAlbumQuery(ctx) || ctx.albumName],
    },
    { name: "alternate_album", queries: alternateAlbumQueries(ctx) },
    ...releaseFallbackTiers(ctx),
    {
      name: "artist_only",
      queries: [ctx.selfTitled ? ctx.artistName : ""],
    },
    { name: "album_only", queries: albumAloneQueries(ctx) },
  ]);
}

// A track search asks for the artist and album, then the artist and title.
// The album title alone matches the most unrelated folders, so it is last.
export function buildTrackSearchTiers(context: TrackSearchContext) {
  const ctx = readTrackSearchContext(context);
  const [track, ...trackVariants] = ctx.trackVariants;
  const strippedTrack = stripVersionSuffix(track);
  const wildcardArtist = bypassBannedArtistTerm(ctx.trackArtist);
  return orderTiers([
    { name: "base_album", queries: [artistAlbumQuery(ctx)] },
    {
      name: "primary_track",
      queries:
        ctx.trackArtist && track
          ? [
              joinSearchParts(ctx.trackArtist, track),
              joinSearchParts(ctx.trackArtist, strippedTrack),
              ...trackVariants
                .slice(0, 1)
                .map((variant) => joinSearchParts(ctx.trackArtist, variant)),
            ]
          : [],
    },
    { name: "alternate_album", queries: alternateAlbumQueries(ctx) },
    { name: "alternate_track", queries: alternateTrackQueries(ctx) },
    ...releaseFallbackTiers(ctx),
    {
      name: "wildcard_track",
      bypass: true,
      queries: [
        wildcardArtist !== ctx.trackArtist && track ? joinSearchParts(wildcardArtist, track) : "",
      ],
    },
    {
      name: "alias_track",
      queries: [ctx.alias && track ? joinSearchParts(ctx.alias, track) : ""],
    },
    {
      name: "album_track",
      queries: [ctx.albumName && track ? joinSearchParts(ctx.albumName, track) : ""],
    },
    { name: "album_only", queries: albumAloneQueries(ctx) },
  ]);
}

export function collectBypassQueries(tiers: SearchTier[]) {
  return tiers.filter((tier) => tier.bypass === true).flatMap((tier) => tier.queries);
}

// A wildcard artist term exists to dodge a filter that drops banned words, so
// it can only pay off when the plain queries found nothing. Once a plain query
// returned files the artist was not filtered, and asking again wildcarded only
// adds unrelated folders to a pile the matcher has to throw away. Hits from an
// earlier wildcard tier prove nothing about the filter, so they never count.
export function shouldTryBypassQuery(
  query: string,
  bypassQueries: ReadonlySet<string>,
  plainResultCount: number,
) {
  return !bypassQueries.has(query) || plainResultCount === 0;
}

const AUDIO_EXTENSIONS = new Set([
  ".flac",
  ".mp3",
  ".m4a",
  ".ogg",
  ".wav",
  ".aac",
  ".opus",
  ".alac",
  ".ape",
  ".wma",
]);

export function isSoulseekAudioFile(filePath: unknown) {
  return AUDIO_EXTENSIONS.has(getFileExtension(filePath));
}

export function groupSoulseekSearchResults<Item extends SoulseekListing>(
  results: Item[] | null | undefined,
) {
  const groups = new Map<string, SoulseekFolder<Item>>();
  for (const item of results ?? []) {
    const parts = getPathParts(item.file);
    if (!parts.length) continue;
    const directoryPath = parts.slice(0, -1).join("/");
    const user = String(item.user || "").trim();
    const key = `${user}\0${directoryPath}`;
    let group = groups.get(key);
    if (!group) {
      group = { key, user, directoryPath, parts, files: [], audioFiles: [] };
      groups.set(key, group);
    }
    group.files.push(item);
    if (item.locked !== true && item.isLocked !== true && isSoulseekAudioFile(item.file))
      group.audioFiles.push(item);
  }
  return [...groups.values()].filter((group) => group.audioFiles.length > 0);
}

export function compareSoulseekPeers(left: SoulseekSearchItem, right: SoulseekSearchItem) {
  return (
    Number(Number(right.slots) > 0) - Number(Number(left.slots) > 0) ||
    (left.queueLength || 0) - (right.queueLength || 0) ||
    (right.speed || 0) - (left.speed || 0)
  );
}

// The best attempts, spread out: at most one per group first, then the rest in
// order. An item without a group only joins the second pass.
export function pickDiverse<T>(
  ranked: T[],
  limit: number,
  keyOf: (item: T) => string,
  groupOf: (item: T) => string | null,
) {
  const picked = new Map<string, T>();
  const groups = new Set<string>();
  for (const spread of [true, false]) {
    for (const item of ranked) {
      if (picked.size >= limit) break;
      const key = keyOf(item);
      const group = spread ? groupOf(item) : null;
      if (picked.has(key) || (spread && (group === null || groups.has(group)))) continue;
      if (group !== null) groups.add(group);
      picked.set(key, item);
    }
  }
  return [...picked.values()];
}

export function selectRankedMatchAttempts<
  T extends { raw?: { user?: unknown; file?: unknown } | null },
>(matches: T[], limit = 5) {
  if (matches.length <= limit) return matches;
  const text = (value: unknown) =>
    String(value || "")
      .trim()
      .toLowerCase();
  return pickDiverse(
    matches,
    limit,
    ({ raw }) => `${text(raw?.user)}\0${text(raw?.file)}`,
    ({ raw }) => text(raw?.user) || null,
  );
}
