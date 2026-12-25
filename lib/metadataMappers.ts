import * as v from "valibot";
import { isOwnKey } from "./ownKey.ts";
import { UUID_REGEX } from "./uuid.ts";
import { formatCatalogGenres } from "./catalogGenres.ts";

const text = v.nullish(v.string());
const texts = v.nullish(v.array(v.string()));

const v1ImageSchema = v.looseObject({ kind: text, url: text });

const linkSchema = v.looseObject({ type: text, target: text });

const v1RatingSchema = v.nullish(
  v.looseObject({ count: v.nullish(v.number()), value: v.nullish(v.number()) }),
);

const releaseClassificationEntries = {
  type: text,
  secondaryTypes: texts,
  releaseStatuses: texts,
};

export const artistAlbumSchema = v.looseObject({
  id: v.string(),
  title: text,
  ...releaseClassificationEntries,
  firstReleaseDate: text,
  rating: v1RatingSchema,
  cover: text,
  trackCount: v.nullish(v.number()),
  listeners: v.nullish(v.number()),
});

const appearsOnAlbumSchema = v.looseObject({
  ...artistAlbumSchema.entries,
  artistId: text,
  artistName: text,
});

const topTrackSchema = v.looseObject({
  recordingId: v.string(),
  title: text,
  albumId: text,
  durationMs: v.nullish(v.number()),
  listeners: v.nullish(v.number()),
});

const similarArtistSchema = v.looseObject({
  id: v.string(),
  name: text,
  score: v.nullish(v.number()),
  image: text,
  genres: texts,
});

const artistRelationSchema = v.looseObject({
  id: text,
  name: text,
  relation: text,
  attributes: texts,
  beginYear: v.nullish(v.number()),
  endYear: v.nullish(v.number()),
  ended: v.nullish(v.boolean()),
});

const artistSchema = v.looseObject({
  id: v.string(),
  name: text,
  sortName: text,
  type: text,
  status: text,
  disambiguation: text,
  overview: text,
  genres: texts,
  aliases: texts,
  images: v.nullish(v.array(v1ImageSchema)),
  links: v.nullish(v.array(linkSchema)),
  relations: v.nullish(v.array(artistRelationSchema)),
  rating: v1RatingSchema,
  listeners: v.nullish(v.number()),
});

export const artistDetailSchema = v.looseObject({
  ...artistSchema.entries,
  albums: v.nullish(v.array(artistAlbumSchema)),
  appearsOn: v.nullish(v.array(appearsOnAlbumSchema)),
  topTracks: v.nullish(v.array(topTrackSchema)),
  similar: v.nullish(v.array(similarArtistSchema)),
});

const trackCreditSchema = v.looseObject({
  id: text,
  name: text,
  joinPhrase: text,
});

const trackSchema = v.looseObject({
  id: text,
  recordingId: text,
  oldRecordingIds: texts,
  title: text,
  nativeTitle: text,
  trackNumber: v.nullish(v.number()),
  trackPosition: v.nullish(v.number()),
  mediumNumber: v.nullish(v.number()),
  durationMs: v.nullish(v.number()),
  artistId: text,
  credits: v.nullish(v.array(trackCreditSchema)),
  popular: v.nullish(v.boolean()),
});

const releaseLabelSchema = v.looseObject({
  id: text,
  name: text,
  catalogNumber: text,
});

const releaseSchema = v.looseObject({
  id: v.string(),
  title: text,
  status: text,
  country: texts,
  label: texts,
  labels: v.nullish(v.array(releaseLabelSchema)),
  media: v.nullish(
    v.array(v.looseObject({ format: text, name: text, position: v.nullish(v.number()) })),
  ),
  trackCount: v.nullish(v.number()),
  tracks: v.nullish(v.array(trackSchema)),
  releaseDate: text,
  disambiguation: text,
});

const recordingCreditEntrySchema = v.looseObject({
  role: text,
  artistId: text,
  artistName: text,
  attributes: texts,
});

const recordingRelationTargetSchema = v.looseObject({
  recordingId: text,
  title: text,
  artistId: text,
  artistName: text,
});

const recordingRelationEntrySchema = v.looseObject({
  samples: v.nullish(v.array(recordingRelationTargetSchema)),
  sampledBy: v.nullish(v.array(recordingRelationTargetSchema)),
  remixOf: v.nullish(v.array(recordingRelationTargetSchema)),
  isCover: v.nullish(v.boolean()),
});

export const albumSchema = v.looseObject({
  id: v.string(),
  title: text,
  artistId: text,
  artists: v.nullish(v.array(artistSchema)),
  type: text,
  secondaryTypes: texts,
  releaseDate: text,
  disambiguation: text,
  genres: texts,
  aliases: texts,
  overview: text,
  images: v.nullish(v.array(v1ImageSchema)),
  cover: text,
  links: v.nullish(v.array(linkSchema)),
  labels: v.nullish(v.array(releaseLabelSchema)),
  releases: v.nullish(v.array(releaseSchema)),
  recordingCredits: v.nullish(v.record(v.string(), v.array(recordingCreditEntrySchema))),
  recordingRelations: v.nullish(v.record(v.string(), recordingRelationEntrySchema)),
  rating: v1RatingSchema,
  listeners: v.nullish(v.number()),
});

const genreArtistSchema = v.looseObject({
  id: v.string(),
  name: text,
  image: text,
  listeners: v.nullish(v.number()),
});

export const genreSchema = v.looseObject({
  name: text,
  artists: v.nullish(v.array(genreArtistSchema)),
});

const poolKey = v.pipe(v.string(), v.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/));
const poolName = v.pipe(v.string(), v.trim(), v.nonEmpty());
const poolId = v.pipe(v.string(), v.regex(UUID_REGEX));

const editionVersion = v.pipe(v.string(), v.regex(/^[0-2][0-9a-f]{16}$/));
const playlistIndexDocument = v.looseObject({
  genres: v.array(
    v.looseObject({
      key: poolKey,
      name: poolName,
      artists: v.pipe(v.number(), v.integer(), v.minValue(1)),
      related: v.array(poolKey),
    }),
  ),
  playlists: v.array(
    v.looseObject({
      id: poolKey,
      name: poolName,
      image: v.nullable(v.string()),
      genres: v.array(poolKey),
      kind: v.picklist([
        "essentials",
        "deep-cuts",
        "decade",
        "blend",
        "era",
        "fresh",
        "now",
        "rising",
        "year",
        "seasonal",
      ]),
      decade: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1900), v.multipleOf(10))),
      year: v.optional(v.pipe(v.number(), v.integer())),
      spotlight: v.optional(v.boolean()),
      version: editionVersion,
    }),
  ),
});

type PlaylistDocument = v.InferOutput<typeof playlistIndexDocument>;
export type PlaylistGenre = PlaylistDocument["genres"][number];
export type PlaylistEdition = PlaylistDocument["playlists"][number];

export class PlaylistIndex {
  readonly genres;
  readonly playlists;
  readonly #byId;
  readonly #byGenre = new Map<string, PlaylistEdition[]>();

  constructor({ genres, playlists }: PlaylistDocument) {
    this.genres = genres;
    this.playlists = playlists;
    this.#byId = new Map(playlists.map((edition) => [edition.id, edition]));
    for (const edition of playlists) {
      for (const key of edition.genres) {
        const group = this.#byGenre.get(key);
        if (group) group.push(edition);
        else this.#byGenre.set(key, [edition]);
      }
    }
  }

  get(id: string) {
    return this.#byId.get(id);
  }

  forGenre(key: string): readonly PlaylistEdition[] {
    return this.#byGenre.get(key) ?? [];
  }
}

export const EDITORIAL_ARCHETYPES = [
  "scene",
  "mood",
  "moment",
  "seasonal",
  "label",
  "city",
  "producer",
  "movement",
  "voices",
  "craft",
  "fresh",
  "now",
  "rising",
  "year",
  "essentials",
  "deep-cuts",
  "decade",
] as const;
export type EditorialArchetype = (typeof EDITORIAL_ARCHETYPES)[number];

export const EDITORIAL_COVER_STYLES = [
  "mood",
  "scene",
  "label",
  "era",
  "chart",
  "essentials",
] as const;
export type EditorialCoverStyle = (typeof EDITORIAL_COVER_STYLES)[number];

const editorialIndexDocument = v.looseObject({
  version: v.literal(2),
  channels: v.array(v.looseObject({ key: poolKey, name: poolName })),
  moods: v.array(poolKey),
  moments: v.array(poolKey),
  playlists: v.array(
    v.looseObject({
      id: poolKey,
      name: poolName,
      description: v.optional(v.string(), ""),
      archetype: v.picklist(EDITORIAL_ARCHETYPES),
      tier: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(3)),
      channels: v.array(poolKey),
      moods: v.optional(v.array(poolKey), []),
      moments: v.optional(v.array(poolKey), []),
      genres: v.array(poolKey),
      era: v.optional(v.tuple([v.number(), v.number()])),
      region: v.optional(v.string()),
      season: v.optional(v.string()),
      year: v.optional(v.pipe(v.number(), v.integer())),
      decade: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1900), v.multipleOf(10))),
      energy: v.optional(v.number()),
      valence: v.optional(v.number()),
      sigArtists: v.optional(v.array(v.number()), []),
      trackCount: v.pipe(v.number(), v.integer(), v.minValue(1)),
      coverStyle: v.optional(v.picklist(EDITORIAL_COVER_STYLES), "scene"),
      image: v.nullable(v.string()),
      spotlight: v.optional(v.boolean()),
      version: editionVersion,
    }),
  ),
});

type EditorialDocument = v.InferOutput<typeof editorialIndexDocument>;
export type EditorialChannel = EditorialDocument["channels"][number];
export type EditorialEntry = EditorialDocument["playlists"][number];

export class EditorialIndex {
  readonly version = 2 as const;
  readonly channels;
  readonly moods;
  readonly moments;
  readonly playlists;
  readonly #byId;
  readonly #byChannel = new Map<string, EditorialEntry[]>();
  readonly #byMood = new Map<string, EditorialEntry[]>();
  readonly #byMoment = new Map<string, EditorialEntry[]>();
  readonly #byGenre = new Map<string, EditorialEntry[]>();
  readonly #byArchetype = new Map<EditorialArchetype, EditorialEntry[]>();

  constructor({ channels, moods, moments, playlists }: EditorialDocument) {
    this.channels = channels;
    this.moods = moods;
    this.moments = moments;
    this.playlists = playlists;
    this.#byId = new Map(playlists.map((entry) => [entry.id, entry]));
    const push = <K>(map: Map<K, EditorialEntry[]>, key: K, entry: EditorialEntry) => {
      const list = map.get(key);
      if (list) list.push(entry);
      else map.set(key, [entry]);
    };
    for (const entry of playlists) {
      push(this.#byArchetype, entry.archetype, entry);
      for (const ch of entry.channels) push(this.#byChannel, ch, entry);
      for (const mood of entry.moods) push(this.#byMood, mood, entry);
      for (const moment of entry.moments) push(this.#byMoment, moment, entry);
      for (const genre of entry.genres) push(this.#byGenre, genre, entry);
    }
  }

  get(id: string) {
    return this.#byId.get(id);
  }

  forChannel(key: string): readonly EditorialEntry[] {
    return this.#byChannel.get(key) ?? [];
  }

  forMood(key: string): readonly EditorialEntry[] {
    return this.#byMood.get(key) ?? [];
  }

  forMoment(key: string): readonly EditorialEntry[] {
    return this.#byMoment.get(key) ?? [];
  }

  forGenre(key: string): readonly EditorialEntry[] {
    return this.#byGenre.get(key) ?? [];
  }

  forArchetype(archetype: EditorialArchetype): readonly EditorialEntry[] {
    return this.#byArchetype.get(archetype) ?? [];
  }
}

export const editorialIndexSchema = v.union([
  v.instance(EditorialIndex),
  v.pipe(
    editorialIndexDocument,
    v.transform((document) => new EditorialIndex(document)),
  ),
]);

export const playlistIndexSchema = v.union([
  v.instance(PlaylistIndex),
  v.pipe(
    playlistIndexDocument,
    v.transform((document) => new PlaylistIndex(document)),
  ),
]);

export const playlistArtistsSchema = v.looseObject({
  artists: v.record(poolId, v.record(poolKey, editionVersion)),
});

const poolTrack = v.looseObject({
  recordingId: poolId,
  title: poolName,
  albumId: poolId,
  albumTitle: poolName,
  durationMs: v.nullable(v.number()),
  year: v.nullable(v.number()),
  cover: v.nullable(v.string()),
});

export const playlistPoolSchema = v.looseObject({
  artists: v.array(
    v.looseObject({
      id: poolId,
      name: poolName,
      genres: v.array(v.string()),
      tracks: v.array(poolTrack),
    }),
  ),
});

const publishedTrack = v.looseObject({
  ...poolTrack.entries,
  artistId: poolId,
  artistName: poolName,
  genres: v.array(v.string()),
});

export const relatedTrackSchema = v.omit(publishedTrack, ["year"]);
export type RelatedTrack = v.InferOutput<typeof relatedTrackSchema>;

export const EDITION_SIZE = 30;
export const publishedTracksSchema = (version: string) =>
  v.looseObject({
    version: v.literal(version),
    tracks: v.pipe(
      v.array(publishedTrack),
      v.length(EDITION_SIZE),
      v.check((tracks) => new Set(tracks.map((track) => track.recordingId)).size === EDITION_SIZE),
      v.check((tracks) => new Set(tracks.map((track) => track.artistId)).size === EDITION_SIZE),
    ),
  });

export const editorialTracksSchema = (version: string) =>
  v.looseObject({
    version: v.literal(version),
    description: v.optional(v.string(), ""),
    relatedIds: v.optional(v.array(poolKey), []),
    tracks: v.pipe(v.array(publishedTrack), v.minLength(1), v.maxLength(120)),
  });

export type EditorialTracksDocument = v.InferOutput<ReturnType<typeof editorialTracksSchema>>;

export type PublishedTrack = v.InferOutput<typeof publishedTrack>;
export type PlaylistPool = v.InferOutput<typeof playlistPoolSchema>;

const freshReleaseSchema = v.looseObject({
  id: v.string(),
  title: text,
  ...releaseClassificationEntries,
  releaseDate: v.string(),
  cover: text,
  artistIds: v.array(v.string()),
  artistName: text,
});

export const freshReleasesSchema = v.looseObject({
  releases: v.array(freshReleaseSchema),
});

export const idLookupSchema = v.looseObject({
  ids: v.record(v.string(), v.looseObject({ recordingId: text, albumId: text, artistId: text })),
});

export const recordingAudioHintsSchema = v.looseObject({
  energy: v.number(),
  valence: v.number(),
  danceable: v.number(),
  acoustic: v.number(),
  aggressive: v.number(),
  electronic: v.number(),
  happy: v.number(),
  party: v.number(),
  relaxed: v.number(),
  sad: v.number(),
  instrumental: v.number(),
  bright: v.number(),
  confidence: v.number(),
});

export type RecordingAudioHints = v.InferOutput<typeof recordingAudioHintsSchema>;

export const audioHintsLookupSchema = v.looseObject({
  audio: v.record(v.string(), recordingAudioHintsSchema),
});

export const genreLookupSchema = v.looseObject({
  albums: v.optional(v.record(v.string(), texts), {}),
  artists: v.optional(v.record(v.string(), texts), {}),
});

export const searchArtistItemSchema = v.looseObject({
  id: v.string(),
  name: text,
  sortName: text,
  type: text,
  disambiguation: text,
  genres: texts,
  aliases: texts,
  image: text,
  listeners: v.nullish(v.number()),
});

export const searchAlbumItemSchema = v.looseObject({
  id: v.string(),
  title: text,
  artistId: text,
  artistName: text,
  type: text,
  secondaryTypes: texts,
  releaseDate: text,
  cover: text,
  listeners: v.nullish(v.number()),
});

export const searchTrackItemSchema = v.looseObject({
  recordingId: v.string(),
  title: text,
  artistId: text,
  artistName: text,
  albumId: text,
  albumTitle: text,
  cover: text,
  durationMs: v.nullish(v.number()),
  listeners: v.nullish(v.number()),
});

export const artistSearchResponseSchema = v.looseObject({
  artists: v.nullish(v.array(v.unknown())),
});

export const albumSearchResponseSchema = v.looseObject({
  albums: v.nullish(v.array(v.unknown())),
});

export const trackSearchResponseSchema = v.looseObject({
  tracks: v.nullish(v.array(v.unknown())),
});

export const searchLabelItemSchema = v.looseObject({
  id: v.string(),
  name: text,
  type: text,
  country: text,
  disambiguation: text,
  aliases: texts,
  releaseCount: v.nullish(v.number()),
  listeners: v.nullish(v.number()),
});

export const labelSearchResponseSchema = v.looseObject({
  labels: v.nullish(v.array(v.unknown())),
});

const labelReleaseSchema = v.looseObject({
  id: v.string(),
  title: text,
  artistId: text,
  artistName: text,
  type: text,
  secondaryTypes: texts,
  releaseDate: text,
  cover: text,
  catalogNumber: text,
  listeners: v.nullish(v.number()),
});

export const labelDetailSchema = v.looseObject({
  id: v.string(),
  name: text,
  type: text,
  country: text,
  disambiguation: text,
  aliases: texts,
  links: v.nullish(v.array(linkSchema)),
  releaseCount: v.nullish(v.number()),
  filteredCount: v.nullish(v.number()),
  offset: v.nullish(v.number()),
  limit: v.nullish(v.number()),
  releases: v.nullish(v.array(labelReleaseSchema)),
  listeners: v.nullish(v.number()),
});

export const unifiedSearchResponseSchema = v.looseObject({
  artists: v.nullish(v.array(v.unknown())),
  albums: v.nullish(v.array(v.unknown())),
  tracks: v.nullish(v.array(v.unknown())),
  labels: v.fallback(v.nullish(v.array(v.unknown())), undefined),
});

export type MetadataImage = { kind: string; url: string };
export type NormalizedArtistAlbum = ReturnType<typeof toNormalizedArtistAlbum>;
export type NormalizedAppearsOnAlbum = ReturnType<typeof toNormalizedAppearsOnAlbum>;
type NormalizedTopTrack = ReturnType<typeof toNormalizedTopTrack>;
type NormalizedSimilarArtist = ReturnType<typeof toNormalizedSimilarArtist>;
export type NormalizedArtist = ReturnType<typeof toNormalizedArtist>;
export type NormalizedTrack = ReturnType<typeof toNormalizedTrack>;
export type NormalizedRelease = ReturnType<typeof toNormalizedRelease>;
export type NormalizedAlbum = ReturnType<typeof toNormalizedAlbum>;
export type NormalizedSearchTrack = ReturnType<typeof toNormalizedSearchTrack>;

function clean(value: string | null | undefined) {
  return value?.trim() ?? "";
}

function cleanList(values: string[] | null | undefined) {
  return (values ?? []).map(clean).filter(Boolean);
}

function normalizeType(value: string | null | undefined) {
  return clean(value) || "Album";
}

function toCount(value: number | null | undefined) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function toRating(rating: v.InferOutput<typeof v1RatingSchema>) {
  const value = rating?.value;
  const count = rating?.count ?? 0;
  return value != null ? { count, value } : null;
}

function toNormalizedImage(image: { kind?: string | null; url?: string | null }) {
  const url = clean(image.url);
  if (!url) return null;
  return { kind: clean(image.kind) || "Cover", url };
}

function toNormalizedLink(link: v.InferOutput<typeof linkSchema>) {
  const target = clean(link.target);
  if (!target) return null;
  return { type: clean(link.type) || "external", target };
}

function toNormalizedImages(
  images: { kind?: string | null; url?: string | null }[] | null | undefined,
) {
  return (images ?? [])
    .map(toNormalizedImage)
    .filter((entry): entry is MetadataImage => entry !== null);
}

function toNormalizedLinks(links: v.InferOutput<typeof linkSchema>[] | null | undefined) {
  return (links ?? []).map(toNormalizedLink).filter((entry) => entry !== null);
}

export function genreSlug(name: string) {
  return String(name || "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function similarScoreToMatch(score: number | null | undefined) {
  if (typeof score !== "number" || !Number.isFinite(score)) return 0;
  return 1 / (1 + Math.exp(-score));
}

const LINKED_ARTIST_PROVIDERS = {
  "deezer.com": "deezer",
  "discogs.com": "discogs",
};

export function getLinkedArtistProviderIds(links: { target: string }[] = []) {
  const providerIds = [];
  for (const link of links) {
    try {
      const url = new URL(link.target);
      const host = url.hostname.toLowerCase().replace(/^www\./, "");
      const provider = isOwnKey(LINKED_ARTIST_PROVIDERS, host)
        ? LINKED_ARTIST_PROVIDERS[host]
        : undefined;
      const segments = url.pathname.split("/").filter(Boolean);
      const artistIndex = segments.findIndex((segment) => segment.toLowerCase() === "artist");
      const id = String(segments[artistIndex + 1] || "").match(/^\d+/)?.[0];
      if (provider && artistIndex >= 0 && id) providerIds.push(`${id}@${provider}`);
    } catch {}
  }
  return [...new Set(providerIds)];
}

// An artist can link more than one Deezer page. Deezer numbers pages in the
// order it makes them, so the lowest is the oldest. The later ones tend to be
// empty copies: Radiohead links 399, with its albums, and 323887691, with none.
export function getLinkedDeezerArtistId(links: { target: string }[] = []) {
  const [original = null] = getLinkedArtistProviderIds(links)
    .filter((id) => id.endsWith("@deezer"))
    .map((id) => id.slice(0, id.indexOf("@")))
    .sort((left, right) => left.length - right.length || left.localeCompare(right));
  return original;
}

function normalizeReleaseClassification({
  type,
  secondaryTypes,
  releaseStatuses,
}: Pick<v.InferOutput<typeof artistAlbumSchema>, "type" | "secondaryTypes" | "releaseStatuses">) {
  const knownSecondaryTypes = cleanList(secondaryTypes);
  return {
    type: normalizeType(type),
    typeKnown: Boolean(clean(type)) && secondaryTypes?.length === knownSecondaryTypes.length,
    secondaryTypes: knownSecondaryTypes,
    releaseStatuses: cleanList(releaseStatuses),
  };
}

export function toNormalizedArtistAlbum(raw: v.InferOutput<typeof artistAlbumSchema>) {
  return {
    id: raw.id,
    title: clean(raw.title),
    ...normalizeReleaseClassification(raw),
    firstReleaseDate: clean(raw.firstReleaseDate) || null,
    rating: toRating(raw.rating),
    cover: clean(raw.cover) || null,
    trackCount: raw.trackCount ?? null,
    listeners: toCount(raw.listeners),
  };
}

function toNormalizedAppearsOnAlbum(raw: v.InferOutput<typeof appearsOnAlbumSchema>) {
  return {
    ...toNormalizedArtistAlbum(raw),
    artistId: clean(raw.artistId) || null,
    artistName: clean(raw.artistName),
  };
}

function toNormalizedTopTrack(raw: v.InferOutput<typeof topTrackSchema>) {
  return {
    recordingId: clean(raw.recordingId),
    title: clean(raw.title),
    albumId: clean(raw.albumId) || null,
    durationMs: raw.durationMs ?? null,
    listeners: toCount(raw.listeners),
  };
}

function toNormalizedSimilarArtist(raw: v.InferOutput<typeof similarArtistSchema>) {
  return {
    id: clean(raw.id),
    name: clean(raw.name),
    score: typeof raw.score === "number" && Number.isFinite(raw.score) ? raw.score : 0,
    image: clean(raw.image) || null,
    genres: raw.genres ? formatCatalogGenres(raw.genres) : null,
  };
}

export type NormalizedArtistRelation = {
  id: string;
  name: string;
  relation: string;
  attributes: string[];
  beginYear: number | null;
  endYear: number | null;
  ended: boolean;
};

export type NormalizedRecordingCredit = {
  role: string;
  artistId: string;
  artistName: string;
  attributes: string[];
};

export type NormalizedRecordingRelationTarget = {
  recordingId: string;
  title: string;
  artistId: string | null;
  artistName: string;
};

export type NormalizedRecordingRelations = {
  samples: NormalizedRecordingRelationTarget[];
  sampledBy: NormalizedRecordingRelationTarget[];
  remixOf: NormalizedRecordingRelationTarget[];
  isCover: boolean;
};

function toNormalizedArtistRelations(
  raw: v.InferOutput<typeof artistRelationSchema>[] | null | undefined,
): NormalizedArtistRelation[] {
  return (raw ?? []).flatMap((entry) => {
    const id = clean(entry.id);
    const name = clean(entry.name);
    const relation = clean(entry.relation);
    if (!id || !name || !relation) return [];
    return [
      {
        id,
        name,
        relation,
        attributes: cleanList(entry.attributes),
        beginYear: typeof entry.beginYear === "number" ? entry.beginYear : null,
        endYear: typeof entry.endYear === "number" ? entry.endYear : null,
        ended: entry.ended === true,
      },
    ];
  });
}

function toNormalizedRecordingCredits(
  raw: Record<string, v.InferOutput<typeof recordingCreditEntrySchema>[]> | null | undefined,
): Record<string, NormalizedRecordingCredit[]> {
  if (!raw) return {};
  const result: Record<string, NormalizedRecordingCredit[]> = {};
  for (const [recordingId, entries] of Object.entries(raw)) {
    const rid = clean(recordingId);
    if (!rid) continue;
    const credits = entries.flatMap((entry) => {
      const role = clean(entry.role);
      const artistId = clean(entry.artistId);
      const artistName = clean(entry.artistName);
      if (!role || !artistId || !artistName) return [];
      return [{ role, artistId, artistName, attributes: cleanList(entry.attributes) }];
    });
    if (credits.length > 0) result[rid] = credits;
  }
  return result;
}

function toRelationTargets(
  entries: v.InferOutput<typeof recordingRelationTargetSchema>[] | null | undefined,
): NormalizedRecordingRelationTarget[] {
  return (entries ?? []).flatMap((entry) => {
    const recordingId = clean(entry.recordingId);
    const title = clean(entry.title);
    if (!recordingId || !title) return [];
    return [
      {
        recordingId,
        title,
        artistId: clean(entry.artistId) || null,
        artistName: clean(entry.artistName),
      },
    ];
  });
}

function toNormalizedRecordingRelations(
  raw: Record<string, v.InferOutput<typeof recordingRelationEntrySchema>> | null | undefined,
): Record<string, NormalizedRecordingRelations> {
  if (!raw) return {};
  const result: Record<string, NormalizedRecordingRelations> = {};
  for (const [recordingId, entry] of Object.entries(raw)) {
    const rid = clean(recordingId);
    if (!rid) continue;
    const samples = toRelationTargets(entry.samples);
    const sampledBy = toRelationTargets(entry.sampledBy);
    const remixOf = toRelationTargets(entry.remixOf);
    const isCover = entry.isCover === true;
    if (samples.length || sampledBy.length || remixOf.length || isCover) {
      result[rid] = { samples, sampledBy, remixOf, isCover };
    }
  }
  return result;
}

export function toNormalizedArtist(raw: v.InferOutput<typeof artistDetailSchema>) {
  const artistRelations = toNormalizedArtistRelations(raw.relations);
  return {
    id: raw.id,
    name: clean(raw.name),
    sortName: clean(raw.sortName || raw.name),
    type: clean(raw.type) || null,
    status: clean(raw.status) || null,
    disambiguation: clean(raw.disambiguation),
    overview: clean(raw.overview),
    genres: formatCatalogGenres(raw.genres),
    aliases: cleanList(raw.aliases),
    images: toNormalizedImages(raw.images),
    links: toNormalizedLinks(raw.links),
    ...(artistRelations.length > 0 && { artistRelations }),
    rating: toRating(raw.rating),
    listeners: toCount(raw.listeners),
    albums: (raw.albums ?? []).map(toNormalizedArtistAlbum),
    appearsOn: (raw.appearsOn ?? []).map(toNormalizedAppearsOnAlbum),
    topTracks: (raw.topTracks ?? []).map(toNormalizedTopTrack),
    similar: (raw.similar ?? []).map(toNormalizedSimilarArtist),
  };
}

export function toNormalizedSearchArtist(raw: v.InferOutput<typeof searchArtistItemSchema>) {
  const name = clean(raw.name);
  const image = clean(raw.image);
  return {
    id: raw.id,
    name,
    sortName: clean(raw.sortName) || name,
    type: clean(raw.type) || null,
    status: null,
    disambiguation: clean(raw.disambiguation),
    overview: "",
    genres: formatCatalogGenres(raw.genres),
    aliases: cleanList(raw.aliases),
    images: image ? [{ kind: "Poster", url: image }] : ([] as MetadataImage[]),
    links: [] as { type: string; target: string }[],
    rating: null,
    listeners: toCount(raw.listeners),
    albums: [] as NormalizedArtistAlbum[],
    appearsOn: [] as NormalizedAppearsOnAlbum[],
    topTracks: [] as NormalizedTopTrack[],
    similar: [] as NormalizedSimilarArtist[],
  } satisfies NormalizedArtist;
}

export function toNormalizedSearchTrack(raw: v.InferOutput<typeof searchTrackItemSchema>) {
  return {
    recordingId: clean(raw.recordingId),
    title: clean(raw.title),
    artistId: clean(raw.artistId) || null,
    artistName: clean(raw.artistName) || "Unknown Artist",
    albumId: clean(raw.albumId) || null,
    albumTitle: clean(raw.albumTitle) || null,
    cover: clean(raw.cover) || null,
    durationMs: raw.durationMs ?? null,
    listeners: toCount(raw.listeners),
  };
}

export function toNormalizedTrack(raw: v.InferOutput<typeof trackSchema>) {
  const trackPosition = raw.trackPosition ?? raw.trackNumber ?? null;
  const credits = (raw.credits ?? []).flatMap((credit) => {
    const name = clean(credit.name);
    return name
      ? [{ name, mbid: clean(credit.id) || null, joinPhrase: credit.joinPhrase ?? "" }]
      : [];
  });
  const nativeTitle = clean(raw.nativeTitle);
  return {
    id: clean(raw.id),
    recordingId: clean(raw.recordingId),
    oldRecordingIds: cleanList(raw.oldRecordingIds),
    title: clean(raw.title),
    ...(nativeTitle && { nativeTitle }),
    trackNumber: raw.trackNumber ?? trackPosition,
    trackPosition,
    mediumNumber: raw.mediumNumber ?? null,
    durationMs: raw.durationMs ?? null,
    artistId: clean(raw.artistId) || null,
    ...(raw.popular && { popular: true }),
    ...(credits.length > 0 && { credits }),
  };
}

function toNormalizedReleaseLabels(
  raw: v.InferOutput<typeof releaseLabelSchema>[] | null | undefined,
) {
  return (raw ?? []).flatMap((entry) => {
    const id = clean(entry.id);
    const name = clean(entry.name);
    if (!id || !name) return [];
    const catalogNumber = clean(entry.catalogNumber) || null;
    return [{ id, name, catalogNumber }];
  });
}

function toNormalizedRelease(raw: v.InferOutput<typeof releaseSchema>) {
  return {
    id: raw.id,
    title: clean(raw.title),
    status: clean(raw.status) || null,
    country: cleanList(raw.country),
    label: cleanList(raw.label),
    labels: toNormalizedReleaseLabels(raw.labels),
    media: (raw.media ?? []).map((entry) => ({
      format: clean(entry.format),
      name: clean(entry.name),
      position: entry.position ?? null,
    })),
    trackCount: raw.trackCount ?? null,
    tracks: (raw.tracks ?? []).map(toNormalizedTrack),
    releaseDate: clean(raw.releaseDate) || null,
    disambiguation: clean(raw.disambiguation),
  };
}

export function toNormalizedSearchLabel(raw: v.InferOutput<typeof searchLabelItemSchema>) {
  return {
    id: raw.id,
    name: clean(raw.name),
    type: clean(raw.type) || null,
    country: clean(raw.country) || null,
    disambiguation: clean(raw.disambiguation),
    aliases: cleanList(raw.aliases),
    releaseCount: toCount(raw.releaseCount),
    listeners: toCount(raw.listeners),
  };
}

export function toNormalizedLabelDetail(raw: v.InferOutput<typeof labelDetailSchema>) {
  const releases = (raw.releases ?? []).map((release) => ({
    id: release.id,
    title: clean(release.title) || "Untitled Release",
    artistId: clean(release.artistId) || null,
    artistName: clean(release.artistName) || "Unknown Artist",
    type: normalizeType(release.type),
    secondaryTypes: cleanList(release.secondaryTypes),
    releaseDate: clean(release.releaseDate) || null,
    cover: clean(release.cover) || null,
    catalogNumber: clean(release.catalogNumber) || null,
    listeners: toCount(release.listeners),
  }));
  return {
    id: raw.id,
    name: clean(raw.name),
    type: clean(raw.type) || null,
    country: clean(raw.country) || null,
    disambiguation: clean(raw.disambiguation),
    aliases: cleanList(raw.aliases),
    links: toNormalizedLinks(raw.links),
    releaseCount: toCount(raw.releaseCount),
    filteredCount: raw.filteredCount ?? releases.length,
    offset: raw.offset ?? 0,
    limit: raw.limit ?? 100,
    listeners: toCount(raw.listeners),
    releases,
  };
}

export type NormalizedSearchLabel = ReturnType<typeof toNormalizedSearchLabel>;

export function toNormalizedAlbum(raw: v.InferOutput<typeof albumSchema>) {
  const artists = (raw.artists ?? []).map((artist) => toNormalizedArtist(artist));
  const images = toNormalizedImages(raw.images);
  const recordingCredits = toNormalizedRecordingCredits(raw.recordingCredits);
  const recordingRelations = toNormalizedRecordingRelations(raw.recordingRelations);
  return {
    id: raw.id,
    title: clean(raw.title),
    artistId: clean(raw.artistId) || artists[0]?.id || null,
    artists,
    type: normalizeType(raw.type),
    secondaryTypes: cleanList(raw.secondaryTypes),
    releaseDate: clean(raw.releaseDate) || null,
    disambiguation: clean(raw.disambiguation),
    genres: formatCatalogGenres(raw.genres),
    aliases: cleanList(raw.aliases),
    overview: clean(raw.overview),
    images,
    cover: clean(raw.cover) || null,
    links: toNormalizedLinks(raw.links),
    labels: toNormalizedReleaseLabels(raw.labels),
    releases: (raw.releases ?? []).map(toNormalizedRelease),
    ...(Object.keys(recordingCredits).length > 0 && { recordingCredits }),
    ...(Object.keys(recordingRelations).length > 0 && { recordingRelations }),
    rating: toRating(raw.rating),
    listeners: toCount(raw.listeners),
  };
}

export function toNormalizedGenre(raw: v.InferOutput<typeof genreSchema>) {
  return {
    name: clean(raw.name),
    artists: (raw.artists ?? [])
      .map((artist) => ({
        id: clean(artist.id),
        name: clean(artist.name),
        image: clean(artist.image) || null,
        listeners: toCount(artist.listeners),
      }))
      .filter((artist) => artist.id && artist.name),
  };
}

export function toNormalizedFreshReleases(raw: v.InferOutput<typeof freshReleasesSchema>) {
  return raw.releases.map((release) => ({
    releaseGroupMbid: release.id,
    title: clean(release.title),
    ...normalizeReleaseClassification(release),
    releaseDate: release.releaseDate,
    coverUrl: clean(release.cover) || null,
    artistMbids: release.artistIds,
    artistName: clean(release.artistName) || "Unknown Artist",
  }));
}

function toLegacyArtistCredit(
  artist: { id?: string | null; name?: string | null } | null,
  fallbackName: string | null | undefined,
  fallbackId: string | null | undefined,
) {
  const artistName = artist?.name || fallbackName || "";
  if (!artistName) return [];
  const artistId = artist?.id || fallbackId || null;
  return [{ name: artistName, artist: { ...(artistId && { id: artistId }), name: artistName } }];
}

function toLegacyReleases(releases: NormalizedAlbum["releases"] | undefined, albumTitle: string) {
  return (releases ?? []).map((release) => ({
    id: release.id,
    status: release.status || null,
    date: release.releaseDate || null,
    title: release.title || albumTitle,
  }));
}

export function toLegacyReleaseGroupSummary(
  album: Pick<NormalizedAlbum, "id" | "title" | "type" | "secondaryTypes" | "rating"> &
    Partial<Pick<NormalizedAlbum, "releaseDate" | "releases" | "artistId" | "listeners">> & {
      artistName?: string | null;
      firstReleaseDate?: string | null;
    },
  artist: { id?: string | null; name?: string | null } | null = null,
  { score = 0 }: { score?: number } = {},
) {
  const listeners = toCount(album.listeners);
  return {
    id: album.id,
    title: album.title,
    "primary-type": album.type || "Album",
    "secondary-types": album.secondaryTypes,
    "first-release-date": album.releaseDate || album.firstReleaseDate || null,
    rating: album.rating || null,
    ...(listeners > 0 && { listenerCount: listeners }),
    score,
    "artist-credit": toLegacyArtistCredit(artist, album.artistName, album.artistId),
    releases: toLegacyReleases(album.releases, album.title),
  };
}

export type LegacyReleaseGroupSummary = ReturnType<typeof toLegacyReleaseGroupSummary>;

export interface AlbumSearchItem {
  id?: string;
  title: string;
  artistName: string;
  artistId: string | null;
  type: string;
  secondaryTypes: string[];
  releaseDate: string | null;
  coverUrl: string | null;
  images: MetadataImage[];
  inLibrary: boolean;
  score: number;
  listeners: number;
  releaseStatuses: string[];
}

export function toAlbumSearchItem(
  entry: v.InferOutput<typeof searchAlbumItemSchema>,
  index: number,
  fallbackArtistName = "",
): AlbumSearchItem {
  const coverUrl = clean(entry.cover) || null;
  return {
    id: entry.id,
    title: entry.title || "Untitled Release",
    artistName: clean(entry.artistName) || fallbackArtistName || "Unknown Artist",
    artistId: clean(entry.artistId) || null,
    type: entry.type || "Album",
    secondaryTypes: (entry.secondaryTypes ?? []).map((value) => value.trim()).filter(Boolean),
    releaseDate: clean(entry.releaseDate) || null,
    coverUrl,
    images: coverUrl ? [{ kind: "Cover", url: coverUrl }] : [],
    inLibrary: false,
    score: Math.max(0, 100 - index),
    listeners: toCount(entry.listeners),
    releaseStatuses: [],
  };
}
