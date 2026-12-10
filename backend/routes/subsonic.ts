import { createHmac, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import * as v from "valibot";

import { APP_NAME, APP_VERSION } from "../config/constants.ts";
import { getSettingsEncryptionKey } from "../db/helpers/settings.ts";
import { hasPermission, resolveSubsonicTokenUser, resolveUser } from "../services/auth.ts";
import { getPlayQueue, getPlayQueueByIndex, savePlayQueue } from "../services/playQueueService.ts";
import {
  streamBitRate,
  streamFormat,
  streamOffset,
  streamSubsonicAudio,
} from "../services/subsonicTranscodeService.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { getLyricsBySongId } from "../services/lyricsService.ts";
import { sendAudioFile } from "../services/audioFileStream.ts";
import { sendFile } from "../services/fileResponses.ts";
import { sendViaNode } from "./shared/sendViaNode.ts";
import { sendCoverArt } from "./shared/sendCoverArt.ts";
import {
  findUniqueLibrarySong,
  getAlbum,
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
import {
  addChannel,
  deleteEpisode,
  downloadEpisode,
  getChannels,
  getNewestEpisodes,
  parseChannelId,
  parseEpisodeId,
  refreshFollowedPodcasts,
  removeChannel,
  resolvePodcastAudio,
} from "../services/subsonicPodcasts.ts";
import { streamEpisode } from "../services/podcasts/stream.ts";
import { RESPONSE_ALREADY_SENT } from "@hono/node-server/utils/response";
import { nowPlayingSongs } from "../services/localPeople.ts";
import {
  getLibraryScanStatus,
  getScheduledLibraryScanJobId,
} from "../services/libraryScanWorker.ts";
import {
  recordPlayEvent,
  sendNowPlaying,
  showScrobbleAsNowPlaying,
} from "../services/playEventService.ts";
import { logger } from "../services/logger.ts";
import { asAppError } from "../../lib/errors.ts";

const SUBSONIC_VERSION = "1.16.1";
const SUBSONIC_NAMESPACE = "http://subsonic.org/restapi";
const SUBSONIC_AUTH_HELP_URL = "https://docs.aurral.org/api/overview/";
const IGNORED_ARTICLES = "The El La Los Las Le Les";
// OpenSubsonic extensions this server implements, advertised by getOpenSubsonicExtensions.
const SUPPORTED_EXTENSIONS = [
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
type SubsonicValidation = {
  format: SubsonicFormat;
  error?: SubsonicFailure;
  password?: string;
  token?: string;
  salt?: string;
};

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

function renderXmlElement(name: string, value: unknown): string {
  if (Array.isArray(value)) return value.map((entry) => renderXmlElement(name, entry)).join("");
  if (value == null) return "";
  if (typeof value !== "object") {
    return `<${name}>${escapeXml(value)}</${name}>`;
  }

  const text: unknown = Object.hasOwn(value, "value") ? Reflect.get(value, "value") : null;
  const attributes = [];
  const children = [];
  for (const [key, entry] of Object.entries(value)) {
    if (XML_OMIT_FIELDS.has(key) || key === "value") continue;
    if (entry == null || entry === undefined) continue;
    if (typeof entry === "object") children.push(renderXmlElement(key, entry));
    else attributes.push(`${key}="${escapeXml(entry)}"`);
  }
  const opening = `<${name}${attributes.length ? ` ${attributes.join(" ")}` : ""}>`;
  const body = [text == null ? "" : escapeXml(text), ...children].join("");
  return body ? `${opening}${body}</${name}>` : opening.slice(0, -1) + "/>";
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

function validateRequest(
  params: SubsonicParams,
  format: SubsonicFormat | null,
): SubsonicValidation {
  if (!format)
    return { format: "xml", error: [0, "Unsupported response format. Use xml or json."] };

  const apiKey = getParameter(params, "apiKey");
  for (const parameter of ["v", "c"]) {
    if (!getParameter(params, parameter)) {
      return { format, error: [10, `Required parameter is missing: ${parameter}`] };
    }
  }
  if (!apiKey && !getParameter(params, "u")) {
    return { format, error: [10, "Required parameter is missing: u"] };
  }

  const password = getParameter(params, "p");
  const token = getParameter(params, "t");
  const salt = getParameter(params, "s");
  const providedMechanisms =
    Number(Boolean(password)) + Number(Boolean(token || salt)) + Number(Boolean(apiKey));
  if (providedMechanisms > 1 || (apiKey && getParameter(params, "u"))) {
    return { format, error: [43, "Multiple conflicting authentication mechanisms provided"] };
  }
  if (apiKey) {
    return { format, error: [42, "API key authentication is not supported"] };
  }
  if (!password && !(token && salt)) {
    return { format, error: [10, "Required parameter is missing: p or t/s"] };
  }

  const version = parseVersion(getParameter(params, "v"));
  if (!version) {
    return {
      format,
      error: [20, "Incompatible Subsonic REST protocol version. Client must upgrade."],
    };
  }
  if (version.major > 1 || (version.major === 1 && version.minor > 16)) {
    return {
      format,
      error: [30, "Incompatible Subsonic REST protocol version. Server must upgrade."],
    };
  }
  if (version.major < 1) {
    return {
      format,
      error: [20, "Incompatible Subsonic REST protocol version. Client must upgrade."],
    };
  }

  return { format, password, token, salt };
}

const artistSortKey = (name: string) => {
  const value = String(name || "");
  const space = value.indexOf(" ");
  return space > 0 &&
    IGNORED_ARTICLES.split(" ").some(
      (article) => article.toLowerCase() === value.slice(0, space).toLowerCase(),
    )
    ? value.slice(space + 1)
    : value;
};

const groupArtists = <T extends { name: string }>(artists: T[]) => {
  const groups = new Map<string, T[]>();
  for (const artist of artists) {
    const name = artistSortKey(artist.name);
    const first = [...name][0] || "#";
    const key = /^\p{L}$/u.test(first) ? first.toUpperCase() : "#";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(artist);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === b ? 0 : a === "#" ? 1 : b === "#" ? -1 : a < b ? -1 : 1))
    .map(([name, artist]) => ({
      name,
      artist: artist.sort((a, b) => artistSortKey(a.name).localeCompare(artistSortKey(b.name))),
    }));
};

function authenticate(params: SubsonicParams, method: string) {
  const validation = validateRequest(params, requestedFormat(params));
  if (validation.error) return { format: validation.format, error: validation.error };

  const { format, password, token, salt } = validation;
  const decodedPassword = password ? decodePassword(password) : null;
  const user = password
    ? decodedPassword == null
      ? null
      : resolveUser(getParameter(params, "u"), decodedPassword)
    : resolveSubsonicTokenUser(getParameter(params, "u"), token, salt);
  if (user) return { format, user };
  logger.debug("subsonic", "Authentication failed", {
    username: getParameter(params, "u"),
    method,
    authentication: password ? "password" : "token",
  });
  const error: SubsonicFailure = password
    ? [40, "Wrong username or password"]
    : [41, "Token authentication failed", SUBSONIC_AUTH_HELP_URL];
  return { format, error };
}

const artistImageSignature = (id: string, key = getSettingsEncryptionKey()) =>
  createHmac("sha256", key).update(`artist-image:${id}`).digest("base64url");

const hasArtistImageSignature = (id: string, signature: string) => {
  const expected = Buffer.from(artistImageSignature(id));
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

async function handleSubsonicRequest(c: Context<AppEnv>, requestedMethod: string) {
  // OpenSubsonic formPost: parameters may arrive in a urlencoded body; query wins on conflicts.
  const params: SubsonicParams = { ...(await formParameters(c)), ...c.req.queries() };
  for (const name of [
    "id",
    "albumId",
    "artistId",
    "playlistId",
    "songId",
    "songIdToAdd",
    "current",
  ]) {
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

  if (method === "artistimage") {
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

  const auth = authenticate(params, requestedMethod);
  if (auth.error) return reply(c, failedResponse(auth.format, ...auth.error));
  const { format, user } = auth;
  const ok = (data: Record<string, unknown> = {}) =>
    reply(c, renderResponse(format, "ok", null, data));
  const fail = (...failure: SubsonicFailure) => reply(c, failedResponse(format, ...failure));
  let imageKey: ReturnType<typeof getSettingsEncryptionKey> | undefined;
  const artistImageUrl = (id: string) =>
    `${c.var.protocol}://${c.req.header("host")}/rest/artistImage?id=${encodeURIComponent(id)}&sig=${artistImageSignature(id, (imageKey ??= getSettingsEncryptionKey()))}`;
  const withImage = <T extends { id: string }>(artist: T) => ({
    ...artist,
    artistImageUrl: artistImageUrl(artist.id),
  });

  if (method === "ping") return ok();
  if (method === "stream" || method === "download") {
    const episode = parseEpisodeId(getParameter(params, "id"));
    if (episode) {
      const audio = resolvePodcastAudio(user.id, episode);
      if (!audio) return notFound(c, "Episode not found");
      if (audio.kind === "file") {
        const sent = await sendViaNode(c, sendAudioFile, audio.path);
        return sent || notFound(c, "Episode file missing");
      }
      const { incoming, outgoing } = c.env;
      c.res.headers.forEach((value, name) => outgoing.setHeader(name, value));
      const result = await streamEpisode(audio.episodeId, incoming, outgoing);
      if (result === "sent") return RESPONSE_ALREADY_SENT;
      return result === "missing"
        ? notFound(c, "Episode not found")
        : c.body("Couldn't stream this episode", 502, { "Content-Type": "text/plain" });
    }
  }
  if (method === "stream") {
    const filePath = resolveStreamPath(getParameter(params, "id"), user);
    if (!filePath) return notFound(c, "Track file missing");
    const outputFormat = v.safeParse(streamFormat, getParameter(params, "format"));
    if (!outputFormat.success) return fail(0, "Unsupported audio format");
    const maxBitRate = v.safeParse(streamBitRate, getParameter(params, "maxBitRate"));
    if (!maxBitRate.success) return fail(0, "maxBitRate must be zero or at least 8 kbps");
    const timeOffset = v.safeParse(streamOffset, getParameter(params, "timeOffset"));
    if (!timeOffset.success) return fail(0, "timeOffset must be a nonnegative number of seconds");
    const sent = await sendViaNode(c, streamSubsonicAudio, filePath, {
      format: outputFormat.output,
      maxBitRate: maxBitRate.output,
      timeOffset: timeOffset.output,
    });
    return sent || notFound(c, "Track file missing");
  }
  if (method === "getuser") {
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
        podcastRole: true,
        scrobblingEnabled: true,
        settingsRole: isAdmin,
        shareRole: false,
        streamRole: true,
        uploadRole: false,
        videoConversionRole: false,
      },
    });
  }
  if (method === "scrobble") {
    const ids = getParameters(params, ["id"]);
    if (ids.length === 0) return fail(10, "Required parameter is missing: id");
    const times = getParameters(params, ["time"]);
    const submission = !["false", "0", "no"].includes(
      getParameter(params, "submission").toLowerCase(),
    );
    ids.forEach((id, index) => {
      const resolved = resolveSong(id, user);
      if (!resolved) return;
      const { song, entry, albumMbid, artistMbid } = resolved;
      const track = {
        trackId: song.id,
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
        });
        if (event) showScrobbleAsNowPlaying(user.id, event, entry);
      } else {
        void sendNowPlaying(user.id, track, entry);
      }
    });
    return ok();
  }
  if (method === "getlicense") {
    return ok({ license: { valid: true } });
  }
  if (method === "getmusicfolders") {
    return ok({
      musicFolders: { musicFolder: [{ id: 1, name: APP_NAME }] },
    });
  }
  if (method === "getscanstatus") {
    const jobId = getScheduledLibraryScanJobId();
    const status = jobId == null ? null : getLibraryScanStatus(jobId);
    return ok({
      scanStatus: {
        scanning: status?.status === "queued" || status?.status === "running",
      },
    });
  }
  if (method === "getnowplaying") {
    return ok({ nowPlaying: { entry: nowPlayingSongs(user) } });
  }
  if (method === "getbookmarks") {
    return ok({ bookmarks: { bookmark: [] } });
  }
  if (method === "saveplayqueue" || method === "saveplayqueuebyindex") {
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
    savePlayQueue(user, {
      ids,
      current,
      position,
      changedBy: getParameter(params, "c"),
    });
    return ok();
  }
  if (method === "getplayqueue") {
    return ok({ playQueue: getPlayQueue(user) });
  }
  if (method === "getplayqueuebyindex") {
    return ok({ playQueueByIndex: getPlayQueueByIndex(user) });
  }
  if (method === "getalbumlist" || method === "getalbumlist2") {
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
  if (method === "getgenres") {
    return ok({ genres: { genre: getGenres() } });
  }
  if (method === "getsongsbygenre") {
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
  }
  if (method === "getrandomsongs") {
    return ok({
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
    });
  }
  if (method === "getartists") {
    return ok({
      artists: {
        ignoredArticles: IGNORED_ARTICLES,
        index: groupArtists(listArtists(user).map(withImage)),
      },
    });
  }
  if (method === "getindexes") {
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
  }
  if (method === "getartist") {
    const artist = getArtist(getParameter(params, "id"), user);
    return artist ? ok({ artist: withImage(artist) }) : fail(70, "Requested data was not found");
  }
  if (method === "getartistinfo" || method === "getartistinfo2") {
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
  if (method === "getalbuminfo" || method === "getalbuminfo2") {
    return getAlbum(getParameter(params, "id"))
      ? ok({ albumInfo: {} })
      : fail(70, "Requested data was not found");
  }
  if (method === "getlyricsbysongid") {
    const id = getParameter(params, "id");
    if (!id) return fail(10, "Required parameter is missing: id");
    return ok({
      lyricsList: { structuredLyrics: await getLyricsBySongId(id, user) },
    });
  }
  if (method === "getlyrics") {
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
  }
  if (method === "getinternetradiostations") {
    return ok({
      internetRadioStations: { internetRadioStation: [] },
    });
  }
  if (method === "getpodcasts") {
    const rawId = getParameter(params, "id");
    const id = rawId ? parseChannelId(rawId) : undefined;
    if (rawId && !id) return fail(70, "Requested data was not found");
    const channel = getChannels(user.id, {
      id: id ?? undefined,
      includeEpisodes: getParameter(params, "includeEpisodes").toLowerCase() !== "false",
    });
    return id && channel.length === 0
      ? fail(70, "Requested data was not found")
      : ok({ podcasts: { channel } });
  }
  if (method === "getnewestpodcasts") {
    const count = Number.parseInt(getParameter(params, "count"), 10);
    return ok({
      newestPodcasts: { episode: getNewestEpisodes(user.id, Number.isFinite(count) ? count : 20) },
    });
  }
  if (method === "refreshpodcasts") {
    refreshFollowedPodcasts(user.id);
    return ok();
  }
  if (method === "createpodcastchannel") {
    const url = getParameter(params, "url").trim();
    if (!url) return fail(10, "Required parameter is missing: url");
    try {
      await addChannel(user.id, url);
      return ok();
    } catch (error) {
      return fail(0, asAppError(error)?.message ?? "Couldn't add this feed");
    }
  }
  if (method === "deletepodcastchannel") {
    const rawId = getParameter(params, "id");
    if (!rawId) return fail(10, "Required parameter is missing: id");
    const id = parseChannelId(rawId);
    return id && removeChannel(user.id, id) ? ok() : fail(70, "Requested data was not found");
  }
  if (method === "downloadpodcastepisode" || method === "deletepodcastepisode") {
    const rawId = getParameter(params, "id");
    if (!rawId) return fail(10, "Required parameter is missing: id");
    const id = parseEpisodeId(rawId);
    const done =
      id && (method === "downloadpodcastepisode" ? downloadEpisode : deleteEpisode)(user.id, id);
    return done ? ok() : fail(70, "Requested data was not found");
  }
  if (method === "getsimilarsongs" || method === "getsimilarsongs2") {
    const id = getParameter(params, "id");
    if (!id) return fail(10, "Required parameter is missing: id");
    const song = await getSimilarSongs(
      id,
      { count: getParameter(params, "count"), artistOnly: method === "getsimilarsongs2" },
      user,
    );
    return ok({ [method === "getsimilarsongs" ? "similarSongs" : "similarSongs2"]: { song } });
  }
  if (method === "getalbum") {
    const album = getAlbum(getParameter(params, "id"), user);
    return album ? ok({ album }) : fail(70, "Requested data was not found");
  }
  if (method === "getsong") {
    const song = getSong(getParameter(params, "id"), user);
    return song ? ok({ song }) : fail(70, "Requested data was not found");
  }
  if (method === "getmusicdirectory") {
    const directory = getMusicDirectory(getParameter(params, "id"), user);
    return directory ? ok({ directory }) : fail(70, "Requested data was not found");
  }
  if (method === "search3" || method === "search2") {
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
  if (method === "getplaylists") {
    return ok({
      playlists: {
        playlist: getSubsonicPlaylists(user),
      },
    });
  }
  if (method === "createplaylist") {
    const playlistId = getParameter(params, "playlistId");
    const name = getParameter(params, "name");
    if (!playlistId && !name) {
      return fail(10, "Required parameter is missing: name");
    }
    try {
      const playlist = playlistId
        ? await updateSubsonicPlaylist(user, {
            playlistId,
            name: name || undefined,
            comment: Object.hasOwn(params, "comment") ? getParameter(params, "comment") : undefined,
            songIds: getParameters(params, ["songId"]),
          })
        : await createSubsonicPlaylist(user, {
            name,
            songIds: getParameters(params, ["songId"]),
          });
      if (!playlist) return fail(70, "Requested data was not found");
      return ok({
        playlist: getSubsonicPlaylist(`shared:${encodeURIComponent(playlist.id)}`, user),
      });
    } catch (error) {
      return fail(...playlistEditFailure(error));
    }
  }
  if (method === "getstarred" || method === "getstarred2") {
    const starred = getStarred(user);
    return ok(
      method === "getstarred2"
        ? { starred2: { ...starred, artist: starred.artist.map(withImage) } }
        : {
            starred: {
              artist: starred.artist.map(toIndexArtist).map(withImage),
              album: starred.album.map(toChildAlbum),
              song: starred.song,
            },
          },
    );
  }
  if (method === "setrating") {
    const id = getParameter(params, "id");
    const rating = getParameter(params, "rating");
    if (!id) return fail(10, "Required parameter is missing: id");
    if (!rating) return fail(10, "Required parameter is missing: rating");
    if (!/^[0-5]$/.test(rating)) return fail(0, "rating must be a whole number from 0 to 5");
    return setRating(user, id, Number(rating)) ? ok() : fail(70, "Requested data was not found");
  }
  if (method === "star" || method === "unstar") {
    const targets = getParameters(params, ["id", "albumId", "artistId"]);
    const changed = method === "star" ? await starMany(user, targets) : unstarMany(user, targets);
    return changed ? ok() : fail(70, "Requested data was not found");
  }
  if (method === "gettopsongs") {
    // OpenSubsonic topSongsByArtistId: an artist id takes precedence over the artist name.
    const artistId = getParameter(params, "id");
    const resolvedArtist = artistId ? getArtist(artistId) : null;
    if (artistId && !resolvedArtist) return fail(70, "Requested data was not found");
    const artist = resolvedArtist?.name || String(getParameter(params, "artist") || "").trim();
    if (!artist) return fail(10, "Required parameter is missing: artist");
    return ok({
      topSongs: {
        song: getTopSongs(artist, { count: getParameter(params, "count") }, user),
      },
    });
  }
  if (method === "getplaylist") {
    const id = getParameter(params, "id");
    const playlist = getSubsonicPlaylist(id, user);
    return playlist ? ok({ playlist }) : fail(70, "Requested data was not found");
  }
  if (method === "updateplaylist") {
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
  if (method === "deleteplaylist") {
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
  }
  if (method === "download") {
    const filePath = resolveStreamPath(getParameter(params, "id"), user);
    const sent = filePath && (await sendViaNode(c, sendAudioFile, filePath));
    return sent || notFound(c, "Track file missing");
  }
  if (method === "getcoverart") {
    return sendCoverArt(c, getParameter(params, "id"), Number(getParameter(params, "size")), user);
  }
  return fail(0, `Unsupported request: ${method}`);
}

export default new Hono<AppEnv>()
  .basePath("/rest")
  .all("/:method", bodyLimit({ maxSize: 100 * 1024 }), (c) =>
    handleSubsonicRequest(c, c.req.param("method")),
  )
  .all("*", (c) => reply(c, failedResponse("xml", 0, "Unsupported request")));
