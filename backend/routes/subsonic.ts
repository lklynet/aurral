import { createHmac, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import * as v from "valibot";

import { APP_NAME, APP_VERSION } from "../config/constants.ts";
import { getSettingsEncryptionKey } from "../db/helpers/settings.ts";
import {
  hasPermission,
  resolveSubsonicTokenUser,
  resolveUser,
  resolveUserFromApiKey,
} from "../services/auth.ts";
import { getPlayQueue, getPlayQueueByIndex, savePlayQueue } from "../services/playQueueService.ts";
import { streamBitRate, streamFormat, streamOffset } from "../services/subsonicTranscodeService.ts";
import { accountRequestLimit } from "../middleware/rateLimit.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { logFailedSignIn } from "../middleware/signInLog.ts";
import { getLyricsBySongId } from "../services/lyricsService.ts";
import { sendAudioFile } from "../services/audioFileStream.ts";
import { parseFriendMediaPath } from "../services/friendLibraries/friendLibraryStore.ts";
import { streamLibraryAudioPath } from "../services/friendLibraries/peerClient.ts";
import { sendFile } from "../services/fileResponses.ts";
import { sendViaNode } from "./shared/sendViaNode.ts";
import { sendImageFile } from "./shared/sendImageFile.ts";
import {
  findUniqueLibrarySong,
  getAlbum,
  getAlbumInfo,
  getAlbumList,
  getArtist,
  getArtistInfo,
  getSubsonicPlaylist,
  getSubsonicPlaylists,
  getLibraryLastModified,
  getGenres,
  getMusicDirectory,
  getRandomSongs,
  getSimilarSongs,
  getSong,
  getSongsByGenre,
  getStarred,
  getTopSongs,
  listArtists,
  createSubsonicPlaylist,
  deleteSubsonicPlaylist,
  resolveCustomArtwork,
  resolvePlaylistArtwork,
  resolveArtworkUrl,
  resolveLibraryArtwork,
  resolveStreamPath,
  searchLibrary,
  setRating,
  starMany,
  toChildAlbum,
  toIndexArtist,
  updateSubsonicPlaylist,
  unstarMany,
  resolveSong,
} from "../services/subsonicLibraryService.ts";
import { nowPlayingSongs } from "../services/localPeople.ts";
import { getLibraryTrackCount } from "../services/libraryQueryService.ts";
import {
  getLibraryScanStatus,
  getScheduledLibraryScanJobId,
  scheduleLibraryScan,
} from "../services/libraryScanWorker.ts";
import {
  recordPlayEvent,
  sendNowPlaying,
  showScrobbleAsNowPlaying,
} from "../services/playEventService.ts";
import { logger } from "../services/logger.ts";
import { getConnectConfig } from "../services/connect/connectStore.ts";
import { asAppError } from "../../lib/errors.ts";

const SUBSONIC_VERSION = "1.16.1";
const SUBSONIC_NAMESPACE = "http://subsonic.org/restapi";
const SUBSONIC_AUTH_HELP_URL = "https://docs.aurral.org/api/overview/";
const IGNORED_ARTICLES = "The El La Los Las Le Les";
// OpenSubsonic extensions this server implements, advertised by getOpenSubsonicExtensions.
const SUPPORTED_EXTENSIONS = [
  { name: "apiKeyAuthentication", versions: [1] },
  { name: "formPost", versions: [1] },
  { name: "topSongsByArtistId", versions: [1] },
  { name: "songLyrics", versions: [1] },
  { name: "transcodeOffset", versions: [1] },
  { name: "indexBasedQueue", versions: [1] },
];
type SubsonicFormat = "xml" | "json";

const isNonNegativeInteger = (value: string) =>
  /^\d+$/.test(value) && Number.isSafeInteger(Number(value));
type SubsonicError = { code: number; message: string; helpUrl?: string };
type SubsonicParams = Record<string, unknown>;
type SubsonicFailure = [code: number, message: string, helpUrl?: string];
type SubsonicAuth =
  | { kind: "apiKey"; apiKey: string }
  | { kind: "password"; username: string; password: string }
  | { kind: "token"; username: string; token: string; salt: string };
type SubsonicValidation = { format: SubsonicFormat } & (
  | { error: SubsonicFailure }
  | { auth: SubsonicAuth }
);

const getParameter = (params: SubsonicParams, name: string) => {
  const value = params[name];
  return String(Array.isArray(value) ? value[0] || "" : value || "");
};

const getParameters = (params: SubsonicParams, names: string[]) =>
  names.flatMap((name) => {
    const value = params[name];
    return (Array.isArray(value) ? value : [value])
      .map((entry) => String(entry || "").trim())
      .filter(Boolean);
  });

function repairDoubleEncodedId(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(repairDoubleEncodedId);
  if (typeof value !== "string" || !/^[a-z-]+%3a/i.test(value)) return value;
  // Some clients encode IDs before URLSearchParams, including the kind separator.
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const normalizeSearchQuery = (value: string) => {
  const query = String(value || "").trim();
  return query === '""' ? "" : query;
};

const escapeXml = (value: unknown) =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

function parseVersion(value: string) {
  const match = /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(value);
  return match ? { major: Number(match[1]), minor: Number(match[2]) } : null;
}

function decodePassword(value: string) {
  if (!value.startsWith("enc:")) return value;
  const encoded = value.slice(4);
  if (!/^(?:[a-f\d]{2})+$/i.test(encoded)) return null;
  return Buffer.from(encoded, "hex").toString("utf8");
}

function responseAttributes(status: "ok" | "failed") {
  return {
    status,
    version: SUBSONIC_VERSION,
    type: APP_NAME,
    serverVersion: APP_VERSION,
    openSubsonic: true,
  };
}

const XML_OMIT_FIELDS = new Set(["albumArtists", "artists", "genres"]);

function renderXmlObject(name: string, value: object): string {
  const text: unknown = Object.hasOwn(value, "value") ? Reflect.get(value, "value") : null;
  const attributes: string[] = [];
  const children: string[] = [];
  for (const [key, entry] of Object.entries(value)) {
    if (XML_OMIT_FIELDS.has(key) || key === "value" || entry == null) continue;
    if (typeof entry === "object") children.push(renderXmlElement(key, entry));
    else attributes.push(`${key}="${escapeXml(entry)}"`);
  }
  const opening = `<${name}${attributes.length ? ` ${attributes.join(" ")}` : ""}>`;
  const body = [text == null ? "" : escapeXml(text), ...children].join("");
  return body ? `${opening}${body}</${name}>` : `${opening.slice(0, -1)}/>`;
}

function renderXmlElement(name: string, value: unknown): string {
  if (Array.isArray(value)) return value.map((entry) => renderXmlElement(name, entry)).join("");
  if (value == null) return "";
  if (typeof value !== "object") return `<${name}>${escapeXml(value)}</${name}>`;
  return renderXmlObject(name, value);
}

// Most Subsonic fields are XML attributes, but artist info fields are child elements.
const asXmlElements = (value: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      typeof entry === "string" ? { value: entry } : entry,
    ]),
  );

function renderXml({
  status,
  data = {},
  error,
}: {
  status: "ok" | "failed";
  data?: Record<string, unknown>;
  error?: SubsonicError | null;
}) {
  const attributes = Object.entries(responseAttributes(status))
    .map(([key, value]) => `${key}="${escapeXml(value)}"`)
    .join(" ");
  const body = error
    ? renderXmlElement("error", error)
    : Object.entries(data)
        .map(([key, value]) => renderXmlElement(key, value))
        .join("");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<subsonic-response xmlns="${SUBSONIC_NAMESPACE}" ${attributes}>${body}</subsonic-response>`;
}

function renderResponse(
  format: SubsonicFormat,
  status: "ok" | "failed" = "ok",
  error: SubsonicError | null = null,
  data: Record<string, unknown> = {},
) {
  if (format === "xml") {
    return {
      contentType: "application/xml; charset=utf-8",
      body: renderXml({ status, data, error }),
    };
  }
  const payload = {
    "subsonic-response": {
      ...responseAttributes(status),
      ...(error ? { error } : data),
    },
  };
  return { contentType: "application/json; charset=utf-8", body: JSON.stringify(payload) };
}

const failedResponse = (format: SubsonicFormat, ...[code, message, helpUrl]: SubsonicFailure) =>
  renderResponse(format, "failed", { code, message, helpUrl });

const PLAYLIST_EDIT_ERROR_CODES: Partial<Record<string, number>> = {
  SUBSONIC_PLAYLIST_READ_ONLY: 50,
  SUBSONIC_PLAYLIST_ENTRY_NOT_FOUND: 70,
};

function playlistEditFailure(error: unknown): SubsonicFailure {
  const failure = asAppError(error);
  const code = failure?.code === undefined ? undefined : PLAYLIST_EDIT_ERROR_CODES[failure.code];
  return failure === undefined || code === undefined
    ? [0, "Failed to update playlist"]
    : [code, failure.message];
}

function requestedFormat(params: SubsonicParams) {
  const format = getParameter(params, "f").toLowerCase() || "xml";
  return format === "xml" || format === "json" ? format : null;
}

function validateProtocolVersion(rawVersion: string): SubsonicFailure | null {
  const version = parseVersion(rawVersion);
  if (!version || version.major < 1) {
    return [20, "Incompatible Subsonic REST protocol version. Client must upgrade."];
  }
  if (version.major > 1 || (version.major === 1 && version.minor > 16)) {
    return [30, "Incompatible Subsonic REST protocol version. Server must upgrade."];
  }
  return null;
}

function validateAuthParams(
  params: SubsonicParams,
): { error: SubsonicFailure } | { auth: SubsonicAuth } {
  if (Object.hasOwn(params, "apiKey")) {
    if (["u", "p", "t", "s"].some((key) => Object.hasOwn(params, key))) {
      return { error: [43, "Multiple conflicting authentication mechanisms provided"] };
    }
    return { auth: { kind: "apiKey", apiKey: getParameter(params, "apiKey") } };
  }
  const username = getParameter(params, "u");
  if (!username) {
    return { error: [10, "Required parameter is missing: u"] };
  }
  const password = getParameter(params, "p");
  const token = getParameter(params, "t");
  const salt = getParameter(params, "s");
  if (password && (token || salt)) {
    return { error: [43, "Multiple conflicting authentication mechanisms provided"] };
  }
  if (password) return { auth: { kind: "password", username, password } };
  if (token && salt) return { auth: { kind: "token", username, token, salt } };
  return { error: [10, "Required parameter is missing: p or t/s"] };
}

function validateRequest(
  params: SubsonicParams,
  format: SubsonicFormat | null,
): SubsonicValidation {
  if (!format) {
    return { format: "xml", error: [0, "Unsupported response format. Use xml or json."] };
  }
  for (const parameter of ["v", "c"]) {
    if (!getParameter(params, parameter)) {
      return { format, error: [10, `Required parameter is missing: ${parameter}`] };
    }
  }
  const authParams = validateAuthParams(params);
  if ("error" in authParams) return { format, error: authParams.error };
  const versionError = validateProtocolVersion(getParameter(params, "v"));
  if (versionError) return { format, error: versionError };
  return { format, ...authParams };
}

const IGNORED_ARTICLE_SET = new Set(IGNORED_ARTICLES.toLowerCase().split(" "));
const ARTIST_COLLATOR = new Intl.Collator();

const artistSortKey = (name: string) => {
  const value = String(name || "");
  const space = value.indexOf(" ");
  return space > 0 && IGNORED_ARTICLE_SET.has(value.slice(0, space).toLowerCase())
    ? value.slice(space + 1)
    : value;
};

function compareArtistGroupKeys(a: string, b: string) {
  if (a === b) return 0;
  if (a === "#") return 1;
  if (b === "#") return -1;
  return a < b ? -1 : 1;
}

const groupArtists = <T extends { name: string }>(artists: T[]) => {
  const groups = new Map<string, { artist: T; sortKey: string }[]>();
  for (const artist of artists) {
    const sortKey = artistSortKey(artist.name);
    const first = sortKey ? String.fromCodePoint(sortKey.codePointAt(0) ?? 35) : "#";
    const key = /^\p{L}$/u.test(first) ? first.toUpperCase() : "#";
    const bucket = groups.get(key);
    if (bucket) bucket.push({ artist, sortKey });
    else groups.set(key, [{ artist, sortKey }]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => compareArtistGroupKeys(a, b))
    .map(([name, entries]) => {
      entries.sort((a, b) => ARTIST_COLLATOR.compare(a.sortKey, b.sortKey));
      return { name, artist: entries.map((entry) => entry.artist) };
    });
};

function resolveAuthenticatedUser(auth: SubsonicAuth) {
  switch (auth.kind) {
    case "apiKey":
      return resolveUserFromApiKey(auth.apiKey);
    case "token":
      return resolveSubsonicTokenUser(auth.username, auth.token, auth.salt);
    case "password": {
      const password = decodePassword(auth.password);
      return password == null ? null : resolveUser(auth.username, password);
    }
  }
}

function authenticate(
  c: Context<AppEnv>,
  params: SubsonicParams,
  method: string,
): { format: SubsonicFormat } & (
  | { error: SubsonicFailure }
  | { user: NonNullable<ReturnType<typeof resolveAuthenticatedUser>> }
) {
  const validation = validateRequest(params, requestedFormat(params));
  if ("error" in validation) return validation;

  const { format, auth } = validation;
  if (method === "tokeninfo" && auth.kind !== "apiKey") {
    const error: SubsonicFailure = [
      42,
      "tokenInfo requires API key authentication",
      SUBSONIC_AUTH_HELP_URL,
    ];
    return { format, error };
  }
  const user = resolveAuthenticatedUser(auth);
  if (user) return { format, user };
  logFailedSignIn(c);
  logger.debug("subsonic", "Authentication failed", {
    ...(auth.kind !== "apiKey" && { username: auth.username }),
    method,
    authentication: auth.kind,
  });
  const failures: Record<SubsonicAuth["kind"], SubsonicFailure> = {
    apiKey: [44, "Invalid API key", SUBSONIC_AUTH_HELP_URL],
    password: [40, "Wrong username or password"],
    token: [41, "Token authentication failed", SUBSONIC_AUTH_HELP_URL],
  };
  const error = failures[auth.kind];
  return { format, error };
}

const artistImageSignature = (id: string, key = getSettingsEncryptionKey()) =>
  createHmac("sha256", key).update(`artist-image:${id}`).digest("base64url");

const hasArtistImageSignature = (id: string, signature: string) => {
  const expected = Buffer.from(artistImageSignature(id));
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
};

const albumImageSignature = (id: string, size: string, key = getSettingsEncryptionKey()) =>
  createHmac("sha256", key).update(`album-image:${id}:${size}`).digest("base64url");

const hasAlbumImageSignature = (id: string, size: string, signature: string) => {
  const expected = Buffer.from(albumImageSignature(id, size));
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
};

const reply = (c: Context<AppEnv>, { contentType, body }: ReturnType<typeof renderResponse>) =>
  c.body(body, 200, { "Content-Type": contentType });

const notFound = (c: Context<AppEnv>, message: string) =>
  c.body(message, 404, { "Content-Type": "text/plain; charset=utf-8" });

const formParameters = (c: Context<AppEnv>) =>
  c.req.header("content-type")?.includes("application/x-www-form-urlencoded")
    ? c.req.parseBody({ all: true })
    : {};

type SubsonicUser = NonNullable<ReturnType<typeof resolveUser>>;

type SubsonicDispatchContext = {
  c: Context<AppEnv>;
  params: SubsonicParams;
  format: SubsonicFormat;
  user: SubsonicUser;
  method: string;
  ok: (data?: Record<string, unknown>) => Response;
  fail: (...failure: SubsonicFailure) => Response;
  artistImageUrl: (id: string) => string;
  albumImageUrl: (id: string, size?: number) => string;
  withImage: <T extends { id: string }>(artist: T) => T & { artistImageUrl: string };
};

type SubsonicHandler = (ctx: SubsonicDispatchContext) => Response | Promise<Response>;

const DOUBLE_ENCODED_ID_PARAMS = [
  "id",
  "albumId",
  "artistId",
  "playlistId",
  "songId",
  "songIdToAdd",
  "current",
];

async function handlePublicArtistImage(c: Context<AppEnv>, params: SubsonicParams) {
  const id = getParameter(params, "id");
  const artwork =
    id.startsWith("artist:") && hasArtistImageSignature(id, getParameter(params, "sig"))
      ? await resolveLibraryArtwork(id)
      : null;
  if (!artwork) return notFound(c, "Cover art not found");
  c.header("Cache-Control", "public, max-age=86400");
  const sent = await sendViaNode(c, sendFile, artwork.filePath, {
    contentType: artwork.contentType,
    dotfiles: "deny",
  });
  return sent || notFound(c, "Cover art not found");
}

async function handlePublicAlbumImage(c: Context<AppEnv>, params: SubsonicParams) {
  const id = getParameter(params, "id");
  const rawSize = getParameter(params, "size");
  const validTarget = id.startsWith("album:") || id.startsWith("art-album:");
  if (!validTarget || !hasAlbumImageSignature(id, rawSize, getParameter(params, "sig"))) {
    return notFound(c, "Cover art not found");
  }
  const size = Number(rawSize);
  if (id.startsWith("art-album:")) {
    const customArtwork = resolveCustomArtwork(id, null);
    if (!customArtwork) return notFound(c, "Cover art not found");
    c.header("Cache-Control", "public, max-age=31536000, immutable");
    const sent = await sendImageFile(c, customArtwork.filePath, size, {
      contentType: customArtwork.contentType,
      dotfiles: "deny",
    });
    return sent || notFound(c, "Cover art not found");
  }
  const artwork = await resolveLibraryArtwork(id, size);
  if (artwork) {
    c.header("Cache-Control", "public, max-age=86400");
    const sent = await sendViaNode(c, sendFile, artwork.filePath, {
      contentType: artwork.contentType,
      dotfiles: "deny",
    });
    return sent || notFound(c, "Cover art not found");
  }
  const artworkUrl = await resolveArtworkUrl(id);
  if (!artworkUrl) return notFound(c, "Cover art not found");
  c.header("Cache-Control", "public, max-age=31536000, immutable");
  return c.redirect(artworkUrl, 302);
}

async function handleStream({ c, params, user, fail }: SubsonicDispatchContext) {
  const filePath = resolveStreamPath(getParameter(params, "id"), user);
  if (!filePath) return notFound(c, "Track file missing");
  const outputFormat = v.safeParse(streamFormat, getParameter(params, "format"));
  if (!outputFormat.success) return fail(0, "Unsupported audio format");
  const maxBitRate = v.safeParse(streamBitRate, getParameter(params, "maxBitRate"));
  if (!maxBitRate.success) return fail(0, "maxBitRate must be zero or at least 8 kbps");
  const timeOffset = v.safeParse(streamOffset, getParameter(params, "timeOffset"));
  if (!timeOffset.success) return fail(0, "timeOffset must be a nonnegative number of seconds");
  const sent = await sendViaNode(c, streamLibraryAudioPath, filePath, {
    format: outputFormat.output,
    maxBitRate: maxBitRate.output,
    timeOffset: timeOffset.output,
  });
  return sent || notFound(c, "Track file missing");
}

function handleGetUser({ user, ok }: SubsonicDispatchContext) {
  const isAdmin = user.role === "admin";
  return ok({
    user: {
      username: user.username,
      adminRole: isAdmin,
      commentRole: false,
      coverArtRole: true,
      downloadRole: true,
      folder: [1],
      jukeboxRole: false,
      playlistRole: hasPermission(user, "accessPlaylists"),
      podcastRole: false,
      scrobblingEnabled: true,
      settingsRole: isAdmin,
      shareRole: false,
      streamRole: true,
      uploadRole: false,
      videoConversionRole: false,
    },
  });
}

function handleScrobble({ params, user, ok, fail }: SubsonicDispatchContext) {
  const ids = getParameters(params, ["id"]);
  if (ids.length === 0) return fail(10, "Required parameter is missing: id");
  const times = getParameters(params, ["time"]);
  const submission = !["false", "0", "no"].includes(
    getParameter(params, "submission").toLowerCase(),
  );
  ids.forEach((id, index) => {
    const resolved = resolveSong(id, user);
    if (!resolved) return;
    const { song, trackId, entry, albumMbid, artistMbid } = resolved;
    const track = {
      trackId,
      title: song.title,
      artist: song.artist,
      album: song.album,
      albumId: song.albumId,
      albumMbid,
      artistMbid,
      trackMbid: song.musicBrainzId,
      durationMs: Number(song.duration || 0) * 1000,
    };
    if (submission) {
      const event = recordPlayEvent(user.id, {
        ...track,
        playedAt: times[index] || undefined,
        source: "subsonic",
        playlistKey: "playlistKey" in resolved ? resolved.playlistKey : undefined,
      });
      if (event) showScrobbleAsNowPlaying(user.id, event, entry);
    } else {
      void sendNowPlaying(user.id, track, entry);
    }
  });
  return ok();
}

function handleSavePlayQueue({ params, user, method, ok, fail }: SubsonicDispatchContext) {
  const ids = getParameters(params, ["id"]);
  const rawPosition = getParameter(params, "position");
  const position = rawPosition ? Math.round(Number(rawPosition)) : null;
  if (position != null && !(Number.isSafeInteger(position) && position >= 0)) {
    return fail(0, "position must be a nonnegative number of milliseconds");
  }
  let current = getParameter(params, "current");
  if (method === "saveplayqueuebyindex" && ids.length) {
    const index = getParameter(params, "currentIndex");
    if (!index) return fail(10, "Required parameter is missing: currentIndex");
    if (!isNonNegativeInteger(index) || Number(index) >= ids.length) {
      return fail(0, "currentIndex must point at one of the ids");
    }
    current = ids[Number(index)] ?? "";
  }
  savePlayQueue(user, { ids, current, position, changedBy: getParameter(params, "c") });
  return ok();
}

function handleGetAlbumList({ params, user, method, ok }: SubsonicDispatchContext) {
  const albums = getAlbumList(
    {
      fromYear: getParameter(params, "fromYear"),
      genre: getParameter(params, "genre"),
      offset: getParameter(params, "offset"),
      size: getParameter(params, "size"),
      toYear: getParameter(params, "toYear"),
      type: getParameter(params, "type"),
      musicFolderId: getParameter(params, "musicFolderId"),
    },
    user,
  );
  return ok(
    method === "getalbumlist"
      ? { albumList: { album: albums.map(toChildAlbum) } }
      : { albumList2: { album: albums } },
  );
}

async function handleGetArtistInfo({
  params,
  format,
  method,
  ok,
  fail,
  artistImageUrl,
}: SubsonicDispatchContext) {
  const info = await getArtistInfo(getParameter(params, "id"));
  if (!info) return fail(70, "Requested data was not found");
  const { id, ...artistInfo } = info;
  const imageUrl = artistImageUrl(id);
  const fields = {
    ...artistInfo,
    smallImageUrl: imageUrl,
    mediumImageUrl: imageUrl,
    largeImageUrl: imageUrl,
  };
  return ok({
    [method === "getartistinfo" ? "artistInfo" : "artistInfo2"]:
      format === "xml" ? asXmlElements(fields) : fields,
  });
}

function handleSearch({ params, user, method, ok, withImage }: SubsonicDispatchContext) {
  const query = normalizeSearchQuery(getParameter(params, "query"));
  const result = searchLibrary(
    query,
    {
      musicFolderId: getParameter(params, "musicFolderId"),
      artistCount: getParameter(params, "artistCount"),
      artistOffset: getParameter(params, "artistOffset"),
      albumCount: getParameter(params, "albumCount"),
      albumOffset: getParameter(params, "albumOffset"),
      songCount: getParameter(params, "songCount"),
      songOffset: getParameter(params, "songOffset"),
    },
    user,
  );
  return ok(
    method === "search3"
      ? { searchResult3: { ...result, artist: result.artist.map(withImage) } }
      : {
          searchResult2: {
            artist: result.artist.map(toIndexArtist).map(withImage),
            album: result.album.map(toChildAlbum),
            song: result.song,
          },
        },
  );
}

async function handleCreatePlaylist({ params, user, ok, fail }: SubsonicDispatchContext) {
  const playlistId = getParameter(params, "playlistId");
  const name = getParameter(params, "name");
  if (!playlistId && !name) return fail(10, "Required parameter is missing: name");
  try {
    const playlist = playlistId
      ? await updateSubsonicPlaylist(user, {
          playlistId,
          name: name || undefined,
          comment: Object.hasOwn(params, "comment") ? getParameter(params, "comment") : undefined,
          songIds: getParameters(params, ["songId"]),
        })
      : await createSubsonicPlaylist(user, { name, songIds: getParameters(params, ["songId"]) });
    if (!playlist) return fail(70, "Requested data was not found");
    return ok({
      playlist: getSubsonicPlaylist(`shared:${encodeURIComponent(playlist.id)}`, user),
    });
  } catch (error) {
    return fail(...playlistEditFailure(error));
  }
}

async function handleUpdatePlaylist({ params, user, ok, fail }: SubsonicDispatchContext) {
  const playlistId = getParameter(params, "playlistId");
  if (!playlistId) return fail(10, "Required parameter is missing: playlistId");
  const songIndexesToRemove = getParameters(params, ["songIndexToRemove"]).map((value) =>
    /^\d+$/.test(value) ? Number(value) : value,
  );
  try {
    const playlist = await updateSubsonicPlaylist(user, {
      playlistId,
      name: Object.hasOwn(params, "name") ? getParameter(params, "name") : undefined,
      comment: Object.hasOwn(params, "comment") ? getParameter(params, "comment") : undefined,
      songIdsToAdd: getParameters(params, ["songIdToAdd"]),
      songIndexesToRemove,
    });
    return playlist ? ok() : fail(70, "Requested data was not found");
  } catch (error) {
    return fail(...playlistEditFailure(error));
  }
}

async function handleGetCoverArt({ c, params, user }: SubsonicDispatchContext) {
  const id = getParameter(params, "id");
  const size = Number(getParameter(params, "size"));
  const customArtwork = resolveCustomArtwork(id, user);
  if (customArtwork) {
    c.header("Cache-Control", "private, max-age=31536000, immutable");
    const sent = await sendImageFile(c, customArtwork.filePath, size, {
      contentType: customArtwork.contentType,
      dotfiles: "deny",
    });
    return sent || notFound(c, "Cover art not found");
  }
  const playlistArtwork = await resolvePlaylistArtwork(id, user);
  if (playlistArtwork) {
    c.header(
      "Cache-Control",
      playlistArtwork.versioned ? "private, max-age=31536000, immutable" : "private, max-age=86400",
    );
    const sent = await sendImageFile(c, playlistArtwork.safePath, size);
    return sent || notFound(c, "Cover art not found");
  }
  const libraryArtwork = await resolveLibraryArtwork(id, size);
  if (libraryArtwork) {
    c.header("Cache-Control", "private, max-age=86400");
    const sent = await sendViaNode(c, sendFile, libraryArtwork.filePath, {
      contentType: libraryArtwork.contentType,
      dotfiles: "deny",
    });
    return sent || notFound(c, "Cover art not found");
  }
  const artworkUrl = await resolveArtworkUrl(id);
  if (!artworkUrl) return notFound(c, "Cover art not found");
  c.header("Cache-Control", "public, max-age=31536000, immutable");
  return c.redirect(artworkUrl, 302);
}

async function handleGetAlbumInfo({
  params,
  format,
  ok,
  fail,
  albumImageUrl,
}: SubsonicDispatchContext) {
  const info = await getAlbumInfo(getParameter(params, "id"));
  if (!info) return fail(70, "Requested data was not found");
  const { coverArt, notes, musicBrainzId, lastFmUrl } = info;
  const fields = {
    ...(notes && { notes }),
    ...(musicBrainzId && { musicBrainzId }),
    ...(lastFmUrl && { lastFmUrl }),
    smallImageUrl: albumImageUrl(coverArt, 300),
    mediumImageUrl: albumImageUrl(coverArt, 600),
    largeImageUrl: albumImageUrl(coverArt),
  };
  return ok({
    albumInfo: format === "xml" ? asXmlElements(fields) : fields,
  });
}

function buildScanStatus(jobId = getScheduledLibraryScanJobId()) {
  const status = jobId == null ? null : getLibraryScanStatus(jobId);
  const scanning = status?.status === "queued" || status?.status === "running";
  const count =
    scanning && status.progress?.stage === "files"
      ? status.progress.done
      : getLibraryTrackCount({ availableOnly: true });
  return { scanning, count };
}

const handleGetSimilarSongs: SubsonicHandler = async ({ params, user, method, ok, fail }) => {
  const id = getParameter(params, "id");
  if (!id) return fail(10, "Required parameter is missing: id");
  const isV2 = method === "getsimilarsongs2";
  const song = await getSimilarSongs(
    id,
    { count: getParameter(params, "count"), artistOnly: isV2 },
    user,
  );
  return ok({ [isV2 ? "similarSongs2" : "similarSongs"]: { song } });
};

const SUBSONIC_HANDLERS: Partial<Record<string, SubsonicHandler>> = {
  ping: ({ ok }) => ok(),
  stream: handleStream,
  getuser: handleGetUser,
  scrobble: handleScrobble,
  getlicense: ({ ok }) => ok({ license: { valid: true } }),
  getmusicfolders: ({ ok }) => ok({ musicFolders: { musicFolder: [{ id: 1, name: APP_NAME }] } }),
  getscanstatus: ({ ok }) => ok({ scanStatus: buildScanStatus() }),
  startscan: ({ params, ok }) => {
    const fullScan = getParameter(params, "fullScan").toLowerCase() === "true";
    return ok({ scanStatus: buildScanStatus(scheduleLibraryScan({ force: fullScan })) });
  },
  getnowplaying: ({ user, ok }) => ok({ nowPlaying: { entry: nowPlayingSongs(user) } }),
  getbookmarks: ({ ok }) => ok({ bookmarks: { bookmark: [] } }),
  saveplayqueue: handleSavePlayQueue,
  saveplayqueuebyindex: handleSavePlayQueue,
  getplayqueue: ({ user, ok }) => ok({ playQueue: getPlayQueue(user) }),
  getplayqueuebyindex: ({ user, ok }) => ok({ playQueueByIndex: getPlayQueueByIndex(user) }),
  getalbumlist: handleGetAlbumList,
  getalbumlist2: handleGetAlbumList,
  getgenres: ({ ok }) => ok({ genres: { genre: getGenres() } }),
  getsongsbygenre: ({ params, user, ok, fail }) => {
    const genre = getParameter(params, "genre").trim();
    if (!genre) return fail(10, "Required parameter is missing: genre");
    return ok({
      songsByGenre: {
        song: getSongsByGenre(
          genre,
          {
            count: getParameter(params, "count"),
            offset: getParameter(params, "offset"),
            musicFolderId: getParameter(params, "musicFolderId"),
          },
          user,
        ),
      },
    });
  },
  getrandomsongs: ({ params, user, ok }) =>
    ok({
      randomSongs: {
        song: getRandomSongs(
          {
            fromYear: getParameter(params, "fromYear"),
            genre: getParameter(params, "genre"),
            size: getParameter(params, "size"),
            toYear: getParameter(params, "toYear"),
            musicFolderId: getParameter(params, "musicFolderId"),
          },
          user,
        ),
      },
    }),
  getartists: ({ user, ok, withImage }) =>
    ok({
      artists: {
        ignoredArticles: IGNORED_ARTICLES,
        index: groupArtists(listArtists(user).map(withImage)),
      },
    }),
  getindexes: ({ params, user, ok, withImage }) => {
    const lastModified = getLibraryLastModified(user);
    const ifModifiedSince = Number.parseInt(getParameter(params, "ifModifiedSince"), 10);
    const unchanged = Number.isFinite(ifModifiedSince) && ifModifiedSince >= lastModified;
    return ok({
      indexes: {
        ignoredArticles: IGNORED_ARTICLES,
        lastModified,
        ...(!unchanged && {
          index: groupArtists(listArtists(user).map(toIndexArtist).map(withImage)),
        }),
      },
    });
  },
  getartist: ({ params, user, ok, fail, withImage }) => {
    const artist = getArtist(getParameter(params, "id"), user);
    return artist ? ok({ artist: withImage(artist) }) : fail(70, "Requested data was not found");
  },
  getartistinfo: handleGetArtistInfo,
  getartistinfo2: handleGetArtistInfo,
  getalbuminfo: handleGetAlbumInfo,
  getalbuminfo2: handleGetAlbumInfo,
  getlyricsbysongid: async ({ params, user, ok, fail }) => {
    const id = getParameter(params, "id");
    if (!id) return fail(10, "Required parameter is missing: id");
    return ok({ lyricsList: { structuredLyrics: await getLyricsBySongId(id, user) } });
  },
  getlyrics: async ({ params, user, ok }) => {
    const song = findUniqueLibrarySong(
      getParameter(params, "artist"),
      getParameter(params, "title"),
      user,
    );
    const lyrics = song ? await getLyricsBySongId(song.id, user) : [];
    return ok({
      lyrics: {
        ...(song && lyrics.length && { artist: song.artist, title: song.title }),
        value: lyrics[0]?.line.map((line) => line.value).join("\n") || "",
      },
    });
  },
  getinternetradiostations: ({ ok }) => ok({ internetRadioStations: { internetRadioStation: [] } }),
  getpodcasts: ({ ok }) => ok({ podcasts: { channel: [] } }),
  getsimilarsongs: handleGetSimilarSongs,
  getsimilarsongs2: handleGetSimilarSongs,
  getalbum: ({ params, user, ok, fail }) => {
    const album = getAlbum(getParameter(params, "id"), user);
    return album ? ok({ album }) : fail(70, "Requested data was not found");
  },
  getsong: ({ params, user, ok, fail }) => {
    const song = getSong(getParameter(params, "id"), user);
    return song ? ok({ song }) : fail(70, "Requested data was not found");
  },
  getmusicdirectory: ({ params, user, ok, fail }) => {
    const directory = getMusicDirectory(getParameter(params, "id"), user);
    return directory ? ok({ directory }) : fail(70, "Requested data was not found");
  },
  search2: handleSearch,
  search3: handleSearch,
  getplaylists: ({ user, ok }) => ok({ playlists: { playlist: getSubsonicPlaylists(user) } }),
  createplaylist: handleCreatePlaylist,
  getstarred: ({ user, ok, withImage }) => {
    const starred = getStarred(user);
    return ok({
      starred: {
        artist: starred.artist.map(toIndexArtist).map(withImage),
        album: starred.album.map(toChildAlbum),
        song: starred.song,
      },
    });
  },
  getstarred2: ({ user, ok, withImage }) => {
    const starred = getStarred(user);
    return ok({ starred2: { ...starred, artist: starred.artist.map(withImage) } });
  },
  setrating: ({ params, user, ok, fail }) => {
    const id = getParameter(params, "id");
    const rating = getParameter(params, "rating");
    if (!id) return fail(10, "Required parameter is missing: id");
    if (!rating) return fail(10, "Required parameter is missing: rating");
    if (!/^[0-5]$/.test(rating)) return fail(0, "rating must be a whole number from 0 to 5");
    return setRating(user, id, Number(rating)) ? ok() : fail(70, "Requested data was not found");
  },
  star: async ({ params, user, ok, fail }) => {
    const targets = getParameters(params, ["id", "albumId", "artistId"]);
    return (await starMany(user, targets)) ? ok() : fail(70, "Requested data was not found");
  },
  unstar: ({ params, user, ok, fail }) => {
    const targets = getParameters(params, ["id", "albumId", "artistId"]);
    return unstarMany(user, targets) ? ok() : fail(70, "Requested data was not found");
  },
  gettopsongs: ({ params, user, ok, fail }) => {
    // OpenSubsonic topSongsByArtistId: an artist id takes precedence over the artist name.
    const artistId = getParameter(params, "id");
    const resolvedArtist = artistId ? getArtist(artistId) : null;
    if (artistId && !resolvedArtist) return fail(70, "Requested data was not found");
    const artist = resolvedArtist?.name || String(getParameter(params, "artist") || "").trim();
    if (!artist) return fail(10, "Required parameter is missing: artist");
    return ok({
      topSongs: { song: getTopSongs(artist, { count: getParameter(params, "count") }, user) },
    });
  },
  getplaylist: ({ params, user, ok, fail }) => {
    const playlist = getSubsonicPlaylist(getParameter(params, "id"), user);
    return playlist ? ok({ playlist }) : fail(70, "Requested data was not found");
  },
  updateplaylist: handleUpdatePlaylist,
  deleteplaylist: async ({ params, user, ok, fail }) => {
    const playlistId = getParameter(params, "id");
    if (!playlistId) return fail(10, "Required parameter is missing: id");
    try {
      return (await deleteSubsonicPlaylist(user, playlistId))
        ? ok()
        : fail(70, "Requested data was not found");
    } catch (error) {
      const [code, message] = playlistEditFailure(error);
      return code ? fail(code, message) : fail(0, "Failed to delete playlist");
    }
  },
  download: async ({ c, params, user, fail }) => {
    const filePath = resolveStreamPath(getParameter(params, "id"), user);
    if (parseFriendMediaPath(filePath)) {
      return fail(50, "Friend library tracks cannot be downloaded via Subsonic");
    }
    const sent = filePath && (await sendViaNode(c, sendAudioFile, filePath));
    return sent || notFound(c, "Track file missing");
  },
  getcoverart: handleGetCoverArt,
};

function resolveSubsonicBaseUrl(c: Context<AppEnv>): string {
  const connectOrigin = c.var.viaConnect ? getConnectConfig().connectUrl : null;
  if (connectOrigin) return connectOrigin.replace(/\/+$/, "");
  return `${c.var.protocol}://${c.req.header("host")}`;
}

async function handleSubsonicRequest(c: Context<AppEnv>, requestedMethod: string) {
  // OpenSubsonic formPost: parameters may arrive in a urlencoded body; query wins on conflicts.
  const params: SubsonicParams = { ...(await formParameters(c)), ...c.req.queries() };
  for (const name of DOUBLE_ENCODED_ID_PARAMS) {
    if (Object.hasOwn(params, name)) params[name] = repairDoubleEncodedId(params[name]);
  }
  const method = requestedMethod.replace(/\.view$/i, "").toLowerCase();
  if (method === "getopensubsonicextensions") {
    // Must be reachable without any authentication parameters so clients can probe capabilities.
    const format = requestedFormat(params);
    if (!format) {
      return reply(c, failedResponse("xml", 0, "Unsupported response format. Use xml or json."));
    }
    return reply(
      c,
      renderResponse(format, "ok", null, { openSubsonicExtensions: SUPPORTED_EXTENSIONS }),
    );
  }
  if (method === "artistimage") return await handlePublicArtistImage(c, params);
  if (method === "albumimage") return await handlePublicAlbumImage(c, params);

  const auth = authenticate(c, params, method);
  if ("error" in auth) return reply(c, failedResponse(auth.format, ...auth.error));
  const { format, user } = auth;
  c.set("user", user);
  const limited = await accountRequestLimit(c, async () => {});
  if (limited) return limited;
  const ok = (data: Record<string, unknown> = {}) =>
    reply(c, renderResponse(format, "ok", null, data));
  const fail = (...failure: SubsonicFailure) => reply(c, failedResponse(format, ...failure));
  if (method === "tokeninfo") return ok({ tokenInfo: { username: user.username } });
  let imageKey: ReturnType<typeof getSettingsEncryptionKey> | undefined;
  const baseUrl = resolveSubsonicBaseUrl(c);
  const artistImageUrl = (id: string) =>
    `${baseUrl}/rest/artistImage?id=${encodeURIComponent(id)}&sig=${artistImageSignature(id, (imageKey ??= getSettingsEncryptionKey()))}`;
  const albumImageUrl = (id: string, size?: number) => {
    const sizeText = size ? String(size) : "";
    const sig = albumImageSignature(id, sizeText, (imageKey ??= getSettingsEncryptionKey()));
    return `${baseUrl}/rest/albumImage?id=${encodeURIComponent(id)}${sizeText ? `&size=${sizeText}` : ""}&sig=${sig}`;
  };
  const withImage = <T extends { id: string }>(artist: T) => ({
    ...artist,
    artistImageUrl: artistImageUrl(artist.id),
  });

  const handler = SUBSONIC_HANDLERS[method];
  if (!handler) return fail(0, `Unsupported request: ${method}`);
  return await handler({
    c,
    params,
    format,
    user,
    method,
    ok,
    fail,
    artistImageUrl,
    albumImageUrl,
    withImage,
  });
}

export default new Hono<AppEnv>()
  .basePath("/rest")
  .all("/:method", bodyLimit({ maxSize: 100 * 1024 }), (c) =>
    handleSubsonicRequest(c, c.req.param("method")),
  )
  .all("*", (c) => reply(c, failedResponse("xml", 0, "Unsupported request")));
