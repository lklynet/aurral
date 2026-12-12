import type {
  ArtistIdentity,
  DiscoveryRecommendation,
} from "../../../backend/services/discovery/recommendationPipeline.ts";

export type ArtistFeedbackSource = Omit<ArtistIdentity, "id"> & {
  id?: string | number | null;
} & Pick<
    DiscoveryRecommendation,
    "tags" | "matchedTags" | "supportingSeeds" | "sourceArtist" | "sourceArtists"
  > & {
    genres?: string[] | null;
    sourceType?: string | null;
    discoveryTier?: string | null;
  };

export type ArtistFeedbackAction = "more_like_this" | "less_like_this" | "block_artist";

type ArtistRecordFields<Id> = {
  id?: Id | null;
  mbid?: string | null;
  foreignArtistId?: string | null;
};

export function getCatalogArtistId(
  artist?:
    | (ArtistRecordFields<string | number> & {
        navigateTo?: string | null;
      })
    | null,
) {
  const id = artist?.navigateTo || artist?.mbid || artist?.foreignArtistId || artist?.id;
  return id && id !== "undefined" && id !== "null" ? String(id) : null;
}

export function getArtistRecordId(
  artist: ArtistRecordFields<string> | null | undefined,
): string | null | undefined;
export function getArtistRecordId(
  artist: ArtistRecordFields<string | number> | null | undefined,
): string | number | null | undefined;
export function getArtistRecordId(artist: ArtistRecordFields<string | number> | null | undefined) {
  return artist?.id || artist?.mbid || artist?.foreignArtistId;
}

const uniqueTextList = (values: (string | null | undefined)[]) => {
  const seen = new Set();
  const out = [];
  for (const entry of values) {
    const normalized = String(entry || "").trim();
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
};

const asList = <T>(value: T[] | null | undefined): T[] => (Array.isArray(value) ? value : []);

const collectTagContext = (artist: ArtistFeedbackSource | null | undefined) =>
  uniqueTextList([
    ...asList(artist?.matchedTags),
    ...asList(artist?.tags),
    ...asList(artist?.genres),
  ]);

const collectSeedContext = (
  artist: ArtistFeedbackSource | null | undefined,
  seedArtistName: string | null | undefined,
) =>
  uniqueTextList([
    ...asList(artist?.supportingSeeds).map((seed) => seed.artistName),
    ...asList(artist?.sourceArtists),
    seedArtistName ?? null,
    artist?.sourceArtist,
  ]);

export const buildArtistFeedbackPayload = (
  artist: ArtistFeedbackSource | null | undefined,
  action: ArtistFeedbackAction,
  options: { sourceContext?: string | null; seedArtistName?: string | null } = {},
) => ({
  artistId: getArtistRecordId(artist),
  artistName: artist?.name || artist?.artistName || null,
  action,
  ...(action === "less_like_this"
    ? { sourceContext: "dont_recommend", tagContext: [], seedContext: [] }
    : {
        sourceContext: options.sourceContext || artist?.sourceType || artist?.discoveryTier || null,
        tagContext: collectTagContext(artist),
        seedContext: collectSeedContext(artist, options.seedArtistName),
      }),
});
