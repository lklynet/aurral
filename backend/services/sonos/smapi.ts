import { createHmac, timingSafeEqual } from "node:crypto";
import { getSettingsEncryptionKey } from "../../db/helpers/settings.ts";
import type { RequestUser } from "../../middleware/requestUser.ts";
import { recordPlayEvent } from "../playEventService.ts";
import {
  getAlbum,
  getAlbumList,
  getArtist,
  getLibraryLastModified,
  getSubsonicPlaylist,
  getSubsonicPlaylists,
  getStarred,
  listArtists,
  resolveSong,
  searchLibrary,
} from "../subsonicLibraryService.ts";
import { claimLinkedToken, mintLinkCode, resolveSonosToken } from "./links.ts";
import { soapFault, soapResponse, type XmlObject } from "./xml.ts";

const MAX_PAGE = 200;
const MIN_SCROBBLE_SECONDS = 30;

type Song = {
  id: string;
  title: string | null;
  artist: string;
  artistId: string;
  album: string;
  albumId?: string;
  duration: number;
  suffix: string;
  track: number;
  coverArt?: string;
  genre?: string;
};
type Result = XmlObject;

class SmapiFault extends Error {
  code: string;
  detail?: XmlObject;
  constructor(code: string, message: string, detail?: XmlObject) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

const unauthorized = () =>
  new SmapiFault(
    "Client.LoginUnauthorized",
    "Failed to authenticate, try re-authorising your account in the Sonos app",
  );
const notFound = () => new SmapiFault("Client.ItemNotFound", "The requested item does not exist.");

const artSignature = (userId: number, id: string) =>
  createHmac("sha256", getSettingsEncryptionKey())
    .update(`sonos-art:${userId}:${id}`)
    .digest("base64url");

export function hasArtSignature(userId: number, id: string, signature: string) {
  const expected = Buffer.from(artSignature(userId, id));
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// Sonos plays these as they are; anything else is transcoded to MP3.
const NATIVE_TYPES: Record<string, string> = {
  mp3: "audio/mpeg",
  flac: "audio/flac",
  m4a: "audio/mp4",
  aac: "audio/mp4",
  mp4: "audio/mp4",
  ogg: "audio/ogg",
  wav: "audio/wav",
};

const nativeType = (suffix: string) => NATIVE_TYPES[suffix.toLowerCase()];

type Context = { baseUrl: string; user: RequestUser; token: string };

const artUrl = ({ baseUrl, user }: Context, id: string | undefined) =>
  id
    ? `${baseUrl}/sonos/art/${user.id}/${encodeURIComponent(id)}?sig=${artSignature(user.id, id)}`
    : undefined;

const page = <T>(items: T[], index: number, count: number) => ({
  index,
  count: Math.min(count, Math.max(items.length - index, 0)),
  total: items.length,
  items: items.slice(index, index + count),
});

type Listing = { index: number; total: number; collections?: XmlObject[]; tracks?: XmlObject[] };

const mediaList = ({ index, total, collections = [], tracks = [] }: Listing): XmlObject => ({
  index,
  count: collections.length + tracks.length,
  total,
  mediaCollection: collections,
  mediaMetadata: tracks,
});

const container = (id: string, title: string, extra: XmlObject = {}): XmlObject => ({
  id,
  itemType: "container",
  title,
  canPlay: false,
  canEnumerate: true,
  ...extra,
});

type AlbumLike = { id: string; name: string; artist: string; artistId: string; coverArt?: string };
const albumItem = (context: Context, album: AlbumLike): XmlObject => ({
  id: album.id,
  itemType: "album",
  title: album.name,
  artist: album.artist,
  artistId: album.artistId,
  canPlay: true,
  canEnumerate: true,
  albumArtURI: artUrl(context, album.coverArt),
});

type ArtistLike = { id: string; name: string; coverArt?: string };
const artistItem = (context: Context, artist: ArtistLike): XmlObject => ({
  id: artist.id,
  itemType: "artist",
  title: artist.name,
  canPlay: false,
  canEnumerate: true,
  albumArtURI: artUrl(context, artist.coverArt),
});

const playlistItem = (
  context: Context,
  playlist: { id: string; name: string; coverArt?: string },
): XmlObject => ({
  id: playlist.id,
  itemType: "playlist",
  title: playlist.name,
  canPlay: true,
  canEnumerate: true,
  albumArtURI: artUrl(context, playlist.coverArt),
});

const trackItem = (context: Context, song: Song): XmlObject => ({
  id: song.id,
  itemType: "track",
  title: song.title ?? "",
  mimeType: nativeType(song.suffix) ?? "audio/mpeg",
  trackMetadata: {
    artistId: song.artistId,
    artist: song.artist,
    albumId: song.albumId,
    album: song.album,
    genre: song.genre,
    duration: Math.round(song.duration),
    albumArtURI: artUrl(context, song.coverArt),
    trackNumber: song.track || undefined,
    canPlay: true,
    canSkip: true,
  },
});

const ROOT = [
  ["artists", "Artists"],
  ["albums", "Albums"],
  ["newest", "Recently added"],
  ["random", "Random albums"],
  ["starred", "Favourites"],
  ["playlists", "Playlists"],
] as const;

const ALBUM_LISTS: Record<string, string> = {
  albums: "alphabeticalByName",
  newest: "newest",
  random: "random",
};

function browse(context: Context, id: string, index: number, count: number): Result {
  const { user } = context;
  if (id === "root") {
    return mediaList({
      index: 0,
      total: ROOT.length,
      collections: ROOT.map(([key, title]) =>
        container(key, title, { canScroll: key === "artists" || key === "albums" }),
      ),
    });
  }
  if (id === "artists") {
    const artists = page(listArtists(user), index, count);
    return mediaList({
      index,
      total: artists.total,
      collections: artists.items.map((a) => artistItem(context, a)),
    });
  }
  const listType = ALBUM_LISTS[id];
  if (listType) {
    // Look one past the page so Sonos knows when there is more to scroll.
    const albums = getAlbumList(
      { type: listType, offset: String(index), size: String(count + 1) },
      user,
    );
    return mediaList({
      index,
      total: index + albums.length,
      collections: albums.slice(0, count).map((a) => albumItem(context, a)),
    });
  }
  if (id === "starred") {
    const albums = page(getStarred(user).album, index, count);
    return mediaList({
      index,
      total: albums.total,
      collections: albums.items.map((a) => albumItem(context, a)),
    });
  }
  if (id === "playlists") {
    const playlists = page(getSubsonicPlaylists(user), index, count);
    return mediaList({
      index,
      total: playlists.total,
      collections: playlists.items.map((p) => playlistItem(context, p)),
    });
  }
  const kind = id.slice(0, id.indexOf(":"));
  if (kind === "artist") {
    const artist = getArtist(id, user);
    if (!artist) throw notFound();
    const albums = page(artist.album, index, count);
    return mediaList({
      index,
      total: albums.total,
      collections: albums.items.map((a) => albumItem(context, a)),
    });
  }
  if (kind === "album") {
    const album = getAlbum(id, user);
    if (!album) throw notFound();
    const songs = page(album.song, index, count);
    return mediaList({
      index,
      total: songs.total,
      tracks: songs.items.map((s) => trackItem(context, s)),
    });
  }
  if (kind === "flow" || kind === "shared") {
    const playlist = getSubsonicPlaylist(id, user);
    if (!playlist) throw notFound();
    const songs = page(playlist.entry, index, count);
    return mediaList({
      index,
      total: songs.total,
      tracks: songs.items.map((s) => trackItem(context, s)),
    });
  }
  throw notFound();
}

function mediaMetadata(context: Context, id: string) {
  const resolved = resolveSong(id, context.user);
  if (!resolved) throw notFound();
  return resolved.song;
}

function search(context: Context, id: string, term: string, index: number, count: number): Result {
  const { user } = context;
  const query = term.trim();
  const limits = { artistCount: "0", albumCount: "0", songCount: "0" };
  if (id === "artists") limits.artistCount = String(index + count);
  else if (id === "albums") limits.albumCount = String(index + count);
  else if (id === "tracks") limits.songCount = String(index + count);
  else return mediaList({ index, total: 0 });
  const result = searchLibrary(query, { ...limits }, user);
  const slice = <T>(items: T[]) => items.slice(index, index + count);
  const collections =
    id === "artists"
      ? slice(result.artist).map((a) => artistItem(context, a))
      : id === "albums"
        ? slice(result.album).map((a) => albumItem(context, a))
        : [];
  const tracks = id === "tracks" ? slice(result.song).map((s) => trackItem(context, s)) : [];
  return mediaList({
    index,
    total: index + collections.length + tracks.length,
    collections,
    tracks,
  });
}

export function reportPlay(user: RequestUser, id: string, seconds: number) {
  const resolved = resolveSong(id, user);
  if (!resolved) return;
  const { song, albumMbid, artistMbid } = resolved;
  const durationMs = Number(song.duration || 0) * 1000;
  const threshold =
    durationMs > 0 ? Math.min(MIN_SCROBBLE_SECONDS, durationMs / 2000) : MIN_SCROBBLE_SECONDS;
  if (seconds < threshold) return;
  recordPlayEvent(user.id, {
    trackId: song.id,
    title: song.title,
    artist: song.artist,
    album: song.album,
    albumId: song.albumId,
    albumMbid,
    artistMbid,
    trackMbid: song.musicBrainzId,
    durationMs,
    source: "sonos",
  });
}

const toInt = (value: string | undefined, fallback: number) => {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

export type SmapiRequest = { method: string; token: string; params: Record<string, string> };

export async function handleSmapi(
  { method, token, params }: SmapiRequest,
  baseUrl: string,
): Promise<{ status: number; body: string }> {
  try {
    return {
      status: 200,
      body: soapResponse(method, await dispatch(method, token, params, baseUrl)),
    };
  } catch (error) {
    if (error instanceof SmapiFault) {
      return { status: 500, body: soapFault(error.code, error.message, error.detail) };
    }
    throw error;
  }
}

async function dispatch(
  method: string,
  token: string,
  params: Record<string, string>,
  baseUrl: string,
): Promise<Result> {
  if (method === "getAppLink") {
    const linkCode = mintLinkCode();
    return {
      getAppLinkResult: {
        authorizeAccount: {
          appUrlStringId: "AppLinkMessage",
          deviceLink: {
            regUrl: `${baseUrl}/sonos/login?linkCode=${linkCode}`,
            linkCode,
            showLinkCode: false,
          },
        },
      },
    };
  }
  if (method === "getDeviceAuthToken") {
    const claim = claimLinkedToken(params.linkCode ?? "");
    if (claim.state === "linked") {
      return {
        getDeviceAuthTokenResult: {
          authToken: claim.token,
          // Sonos's sentinel for "this service does not issue refreshable keys".
          privateKey: "alwaysReauthenticate",
          userInfo: { nickname: claim.nickname },
        },
      };
    }
    throw new SmapiFault(
      "Client.NOT_LINKED_RETRY",
      claim.state === "waiting"
        ? "Waiting for the account to be linked"
        : "This link code has expired, start linking again from the Sonos app",
      { "ns:SonosError": "5", "ns:ExceptionInfo": "NOT_LINKED_RETRY" },
    );
  }

  const user = token ? resolveSonosToken(token) : null;
  if (!user) throw unauthorized();
  const context: Context = { baseUrl, user, token };
  const count = Math.min(toInt(params.count, 100), MAX_PAGE);
  const index = toInt(params.index, 0);

  switch (method) {
    case "getLastUpdate": {
      const changed = String(getLibraryLastModified(user));
      return { getLastUpdateResult: { catalog: changed, favorites: changed, pollInterval: 60 } };
    }
    case "getMetadata":
      return { getMetadataResult: browse(context, params.id ?? "root", index, count) };
    case "getMediaMetadata":
      return {
        getMediaMetadataResult: trackItem(context, mediaMetadata(context, params.id ?? "")),
      };
    case "getMediaURI": {
      const song = mediaMetadata(context, params.id ?? "");
      const transcode = nativeType(song.suffix) ? "" : "?format=mp3";
      return {
        getMediaURIResult: `${baseUrl}/sonos/stream/${encodeURIComponent(song.id)}${transcode}`,
        httpHeaders: { httpHeader: { header: "Authorization", value: `Bearer ${token}` } },
      };
    }
    case "search":
      return { searchResult: search(context, params.id ?? "", params.term ?? "", index, count) };
    case "reportPlaySeconds":
      reportPlay(user, params.id ?? "", toInt(params.seconds, 0));
      return { reportPlaySecondsResult: {} };
    case "reportAccountAction":
      return {};
    default:
      throw new SmapiFault("Client.MethodNotSupported", `Unsupported method: ${method}`);
  }
}
