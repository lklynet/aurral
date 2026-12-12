import { isRecord } from "../../lib/isRecord.ts";

export type DiscordCoverSearch = { title: string; artist: string; album?: string };
export type DiscordFetch = (url: string) => Promise<Response>;

const ARTIST_SEPARATORS = [" feat. ", " ft. ", " featuring ", ", ", " & "];
const COVER_PATTERN =
  /^https:\/\/(?:cdn-images|e-cdns-images)\.dzcdn\.net\/images\/cover\/[a-f0-9]+\/[\w.-]+$/i;

const normalize = (value: string | null | undefined) =>
  value?.trim().normalize("NFC").toLowerCase() ?? "";

const searchArtist = (value: string | null | undefined) =>
  value?.replace(/^Preview\s*·\s*/i, "").trim() ?? "";

export const discordAlbumName = (value: string | null | undefined) =>
  normalize(value).replace(/\s+-\s+(?:single|ep)$/, "");

export const sameDiscordArtist = (credit: string, artist: string | null | undefined) => {
  const name = normalize(searchArtist(artist));
  const value = normalize(searchArtist(credit));
  return (
    name.length > 0 &&
    (value === name || ARTIST_SEPARATORS.some((separator) => value.startsWith(name + separator)))
  );
};

export const isDiscordCoverUrl = (value: string | null | undefined) =>
  typeof value === "string" && value.length <= 256 && COVER_PATTERN.test(value);

const defaultFetch: DiscordFetch = (url) =>
  fetch(url, {
    redirect: "error",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(4_000),
  });

type DeezerItem = { title: string; artist: string; album: string; cover?: string };

const text = (value: unknown) => (typeof value === "string" ? value : "");

const readDeezerItem = (value: unknown): DeezerItem | null => {
  if (!isRecord(value)) return null;
  const album = isRecord(value.album) ? value.album : null;
  const cover = text(album?.cover_big) || text(value.cover_big) || undefined;
  return {
    title: text(value.title),
    artist: isRecord(value.artist) ? text(value.artist.name) : "",
    album: text(album?.title),
    ...(cover && { cover }),
  };
};

const searchDeezer = async (type: "track" | "album", query: string, fetchImpl: DiscordFetch) => {
  const url = new URL(`https://api.deezer.com/search/${type}`);
  url.search = new URLSearchParams({ q: query, limit: "20" }).toString();
  try {
    const response = await fetchImpl(url.href);
    if (!response.ok) return [];
    const body: unknown = await response.json();
    if (!isRecord(body) || !Array.isArray(body.data)) return [];
    return body.data.flatMap((entry) => {
      const item = readDeezerItem(entry);
      return item ? [item] : [];
    });
  } catch {
    return [];
  }
};

export async function findDiscordCover(
  track: DiscordCoverSearch,
  fetchImpl: DiscordFetch = defaultFetch,
) {
  const artist = searchArtist(track.artist);
  if (!track.title.trim() || !artist) return undefined;
  const wantedAlbum = discordAlbumName(track.album);
  const tracks = await searchDeezer("track", `${artist} ${track.title}`, fetchImpl);
  const match = tracks.find(
    (item) =>
      normalize(item.title) === normalize(track.title) &&
      sameDiscordArtist(artist, item.artist) &&
      (!wantedAlbum || discordAlbumName(item.album) === wantedAlbum) &&
      isDiscordCoverUrl(item.cover),
  );
  if (match?.cover) return match.cover;
  if (!wantedAlbum) return undefined;

  const albums = await searchDeezer("album", `${artist} ${track.album}`, fetchImpl);
  const album = albums.find(
    (item) =>
      sameDiscordArtist(artist, item.artist) &&
      discordAlbumName(item.title) === wantedAlbum &&
      isDiscordCoverUrl(item.cover),
  );
  return album?.cover;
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
