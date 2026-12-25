import { isRecord } from "../../lib/isRecord.ts";
import { isDiscordArtworkUrl } from "./discordActivity.ts";

export type DiscordCoverSearch = { title: string; artist: string; album?: string };
export type DiscordFetch = (url: string) => Promise<Response>;

const ARTIST_SEPARATORS = [" feat. ", " ft. ", " featuring ", ", ", " & "];
const AURRALBRAINZ_BASE = "https://data.aurral.org";
const ITUNES_SEARCH_URL = "https://itunes.apple.com/search";
const ITUNES_ARTWORK_SIZE = /\/\d+x\d+(bb\.[a-z]+)$/i;

const normalize = (value: string | null | undefined) =>
  value?.trim().normalize("NFC").toLowerCase() ?? "";

const searchArtist = (value: string | null | undefined) =>
  value?.replace(/^Preview\s*·\s*/i, "").trim() ?? "";

const discordAlbumName = (value: string | null | undefined) =>
  normalize(value).replace(/\s+-\s+(?:single|ep)$/, "");

export const sameDiscordArtist = (credit: string, artist: string | null | undefined) => {
  const name = normalize(searchArtist(artist));
  const value = normalize(searchArtist(credit));
  return (
    name.length > 0 &&
    (value === name || ARTIST_SEPARATORS.some((separator) => value.startsWith(name + separator)))
  );
};

export const isDiscordCoverUrl = (value: string | null | undefined) => isDiscordArtworkUrl(value);

const defaultFetch: DiscordFetch = (url) =>
  fetch(url, {
    redirect: "error",
    headers: { accept: "application/json", "user-agent": "Aurral/2.0" },
    signal: AbortSignal.timeout(4_000),
  });

const text = (value: unknown) => (typeof value === "string" ? value : "");

const scaleItunesCover = (url: string) =>
  url ? url.replace(ITUNES_ARTWORK_SIZE, "/600x600$1") : "";

async function fetchList(url: string, field: string, fetchImpl: DiscordFetch): Promise<unknown[]> {
  try {
    const response = await fetchImpl(url);
    if (!response.ok) return [];
    const body: unknown = await response.json();
    if (!isRecord(body)) return [];
    const list: unknown = body[field];
    return Array.isArray(list) ? (list as unknown[]) : [];
  } catch {
    return [];
  }
}

type CoverCandidate = { title: string; artist: string; album: string; cover: string };

const matchesTrackCover = (
  item: CoverCandidate,
  artist: string,
  title: string,
  wantedAlbum: string,
) =>
  normalize(item.title) === normalize(title) &&
  sameDiscordArtist(artist, item.artist) &&
  (!wantedAlbum || discordAlbumName(item.album) === wantedAlbum) &&
  isDiscordCoverUrl(item.cover);

const matchesAlbumCover = (item: CoverCandidate, artist: string, wantedAlbum: string) =>
  sameDiscordArtist(artist, item.artist) &&
  discordAlbumName(item.album) === wantedAlbum &&
  isDiscordCoverUrl(item.cover);

const pickMatchingCover = (
  entries: unknown[],
  read: (entry: Record<string, unknown>) => CoverCandidate,
  predicate: (candidate: CoverCandidate) => boolean,
) => {
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const candidate = read(entry);
    if (predicate(candidate)) return candidate.cover;
  }
  return undefined;
};

const readAurralTrack = (entry: Record<string, unknown>): CoverCandidate => ({
  title: text(entry.title),
  artist: text(entry.artistName),
  album: text(entry.albumTitle),
  cover: text(entry.cover),
});

const readAurralAlbum = (entry: Record<string, unknown>): CoverCandidate => ({
  title: "",
  artist: text(entry.artistName),
  album: text(entry.title),
  cover: text(entry.cover),
});

const readItunesEntry = (entry: Record<string, unknown>): CoverCandidate => ({
  title: text(entry.trackName),
  artist: text(entry.artistName),
  album: text(entry.collectionName),
  cover: scaleItunesCover(text(entry.artworkUrl100)),
});

async function searchAurralBrainz(
  artist: string,
  title: string,
  wantedAlbum: string,
  rawAlbum: string | undefined,
  fetchImpl: DiscordFetch,
) {
  const trackUrl = new URL(`${AURRALBRAINZ_BASE}/v1/search/track`);
  trackUrl.search = new URLSearchParams({ q: title, artist, limit: "10" }).toString();
  const tracks = await fetchList(trackUrl.href, "tracks", fetchImpl);
  const trackCover = pickMatchingCover(tracks, readAurralTrack, (item) =>
    matchesTrackCover(item, artist, title, wantedAlbum),
  );
  if (trackCover) return trackCover;

  if (!wantedAlbum || !rawAlbum) return undefined;
  const albumUrl = new URL(`${AURRALBRAINZ_BASE}/v1/search/album`);
  albumUrl.search = new URLSearchParams({ q: rawAlbum, artist, limit: "10" }).toString();
  const albums = await fetchList(albumUrl.href, "albums", fetchImpl);
  return pickMatchingCover(albums, readAurralAlbum, (item) =>
    matchesAlbumCover(item, artist, wantedAlbum),
  );
}

async function searchItunes(
  artist: string,
  title: string,
  wantedAlbum: string,
  rawAlbum: string | undefined,
  fetchImpl: DiscordFetch,
) {
  const songUrl = new URL(ITUNES_SEARCH_URL);
  songUrl.search = new URLSearchParams({
    term: `${artist} ${title}`,
    media: "music",
    entity: "song",
    limit: "10",
  }).toString();
  const songs = await fetchList(songUrl.href, "results", fetchImpl);
  const songCover = pickMatchingCover(songs, readItunesEntry, (item) =>
    matchesTrackCover(item, artist, title, wantedAlbum),
  );
  if (songCover) return songCover;

  if (!wantedAlbum || !rawAlbum) return undefined;
  const albumUrl = new URL(ITUNES_SEARCH_URL);
  albumUrl.search = new URLSearchParams({
    term: `${artist} ${rawAlbum}`,
    media: "music",
    entity: "album",
    limit: "10",
  }).toString();
  const albums = await fetchList(albumUrl.href, "results", fetchImpl);
  return pickMatchingCover(albums, readItunesEntry, (item) =>
    matchesAlbumCover(item, artist, wantedAlbum),
  );
}

export async function findDiscordCover(
  track: DiscordCoverSearch,
  fetchImpl: DiscordFetch = defaultFetch,
) {
  const artist = searchArtist(track.artist);
  if (!track.title.trim() || !artist) return undefined;
  const wantedAlbum = discordAlbumName(track.album);
  return (
    (await searchAurralBrainz(artist, track.title, wantedAlbum, track.album, fetchImpl)) ??
    (await searchItunes(artist, track.title, wantedAlbum, track.album, fetchImpl))
  );
}

type CoverEntry = { retryAfter: number; url?: string };

export class DiscordArtwork {
  #covers = new Map<string, CoverEntry>();
  #fetch: DiscordFetch;
  #now: () => number;

  constructor(fetchImpl: DiscordFetch = defaultFetch, now: () => number = Date.now) {
    this.#fetch = fetchImpl;
    this.#now = now;
  }

  get(track: DiscordCoverSearch, onCover?: (url: string) => void) {
    const key = JSON.stringify([track.artist, track.album, track.title]);
    const cached = this.#covers.get(key);
    if (cached && cached.retryAfter > this.#now()) return cached.url;
    if (this.#covers.size >= 100) {
      const oldest = this.#covers.keys().next().value;
      if (oldest !== undefined) this.#covers.delete(oldest);
    }

    const entry: CoverEntry = { retryAfter: this.#now() + 5 * 60_000 };
    this.#covers.set(key, entry);
    void findDiscordCover(track, this.#fetch)
      .then((url) => {
        entry.url = url;
        if (url) {
          entry.retryAfter = Infinity;
          onCover?.(url);
        }
      })
      .catch(() => {});
    return undefined;
  }
}
