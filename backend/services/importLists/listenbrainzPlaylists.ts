import { createHash } from "node:crypto";
import { getListenHistory } from "../listeningHistory.ts";
import { listenbrainzRequest } from "../apiClients/listenbrainz.ts";
import { LISTENBRAINZ_API } from "../../config/constants.ts";
import { scrobbleConnectionStore } from "../scrobbleConnectionStore.ts";
import * as v from "valibot";
import { lenient, lenientCount } from "../integrationData.ts";
import {
  listenbrainzPlaylistEntrySchema,
  parseListenBrainzPlaylist,
  type ListenBrainzPlaylist,
} from "./listenbrainzTracks.ts";

const PLAYLIST_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PLAYLIST_EXTENSION = "https://musicbrainz.org/doc/jspf#playlist";
const GENERATED_PLAYLIST_TYPES = ["weekly-jams", "weekly-exploration"] as const;
type GeneratedPlaylistType = (typeof GENERATED_PLAYLIST_TYPES)[number];
const isGeneratedPlaylistType = (value: string): value is GeneratedPlaylistType =>
  GENERATED_PLAYLIST_TYPES.some((type) => type === value);
const GENERATED_PLAYLIST_NAMES = {
  "weekly-jams": "Weekly Jams",
  "weekly-exploration": "Weekly Exploration",
};

type CodedError = Error & { statusCode?: number };

type ListenBrainzPlaylistEntry = v.InferOutput<typeof listenbrainzPlaylistEntrySchema>;

const playlistPageSchema = v.fallback(
  v.looseObject({
    playlists: lenient(v.array(listenbrainzPlaylistEntrySchema)),
    playlist_count: lenientCount,
  }),
  {},
);

const getConnection = (userId: number | undefined) => {
  const connection = scrobbleConnectionStore.getConnection(userId, "listenbrainz");
  if (connection && !connection.baseUrl) return connection;
  const error: CodedError = new Error("ListenBrainz is not connected");
  error.statusCode = 401;
  throw error;
};

const unwrapPlaylist = (entry: ListenBrainzPlaylistEntry): ListenBrainzPlaylist =>
  entry.playlist ?? entry;

const getPlaylistId = (playlist: ListenBrainzPlaylist | undefined) => {
  const identifier = String(playlist?.identifier || "").trim();
  const match = identifier.match(/\/playlist\/([^/]+)\/?$/i);
  return match?.[1] || "";
};

const getGeneratedPlaylistType = (playlist: ListenBrainzPlaylist | undefined) => {
  const sourcePatch = String(
    playlist?.extension?.[PLAYLIST_EXTENSION]?.additional_metadata?.algorithm_metadata
      ?.source_patch || "",
  )
    .trim()
    .toLowerCase();
  return isGeneratedPlaylistType(sourcePatch) ? sourcePatch : null;
};

const getPlaylistTimestamp = (playlist: ListenBrainzPlaylist | undefined) => {
  const value = playlist?.date || playlist?.extension?.[PLAYLIST_EXTENSION]?.last_modified_at || "";
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : 0;
};

const validatePlaylistId = (playlistId: unknown) => {
  const id = String(playlistId || "").trim();
  if (PLAYLIST_ID_PATTERN.test(id)) return id;
  const error: CodedError = new Error("A valid ListenBrainz playlist ID is required");
  error.statusCode = 400;
  throw error;
};

const fetchPlaylistPages = async ({
  username,
  token,
  path,
}: {
  username: string;
  token?: string;
  path: string;
}) => {
  const count = 100;
  const playlists: ListenBrainzPlaylistEntry[] = [];
  let offset = 0;
  let playlistCount = null;
  do {
    const payload = v.parse(
      playlistPageSchema,
      await listenbrainzRequest(
        `/1/user/${encodeURIComponent(username)}/playlists${path}`,
        { count, offset },
        { token, baseUrl: LISTENBRAINZ_API, ttlSeconds: 3600 },
      ),
    );
    const page = payload.playlists ?? [];
    playlists.push(...page);
    offset += page.length;
    playlistCount =
      payload.playlist_count != null && Number.isFinite(Number(payload.playlist_count))
        ? Number(payload.playlist_count)
        : null;
    if (!page.length || !token) break;
    if (playlistCount == null && page.length < count) break;
  } while (playlistCount == null || offset < playlistCount);
  return playlists;
};

const fetchPlaylistTrackCount = async ({
  playlistId,
  token,
}: {
  playlistId: string;
  token: string;
}) => {
  const payload = await listenbrainzRequest(
    `/1/playlist/${encodeURIComponent(playlistId)}`,
    { fetch_metadata: false },
    { token, baseUrl: LISTENBRAINZ_API },
  );
  const playlist = unwrapPlaylist(v.parse(listenbrainzPlaylistEntrySchema, payload));
  return playlist.track ? playlist.track.length : null;
};

const getLatestGeneratedPlaylists = (entries: ListenBrainzPlaylistEntry[]) => {
  const latest = new Map<
    GeneratedPlaylistType,
    {
      id: string;
      name: string;
      sourceType: GeneratedPlaylistType;
      trackCount: number | null;
      timestamp: number;
    }
  >();
  for (const entry of entries) {
    const playlist = unwrapPlaylist(entry);
    const sourceType = getGeneratedPlaylistType(playlist);
    const id = getPlaylistId(playlist);
    if (!sourceType || !PLAYLIST_ID_PATTERN.test(id)) continue;
    const candidate = {
      id,
      name: GENERATED_PLAYLIST_NAMES[sourceType],
      sourceType,
      trackCount:
        Array.isArray(playlist.track) && playlist.track.length > 0 ? playlist.track.length : null,
      timestamp: getPlaylistTimestamp(playlist),
    };
    const previous = latest.get(sourceType);
    if (!previous || candidate.timestamp > previous.timestamp) {
      latest.set(sourceType, candidate);
    }
  }
  return GENERATED_PLAYLIST_TYPES.flatMap((sourceType) => {
    const playlist = latest.get(sourceType);
    if (!playlist) return [];
    return [playlist];
  });
};

const getGeneratedPlaylistTypeOrThrow = (value: unknown) => {
  const sourceType = String(value || "")
    .trim()
    .toLowerCase();
  if (isGeneratedPlaylistType(sourceType)) return sourceType;
  const error: CodedError = new Error("A valid ListenBrainz generated playlist type is required");
  error.statusCode = 400;
  throw error;
};

const collectListedPlaylists = (
  playlists: v.InferOutput<typeof listenbrainzPlaylistEntrySchema>[],
  generatedPlaylists: { id: string; name: string; trackCount: number | null }[],
) => {
  const normalizedPlaylists = new Map<
    string,
    { id: string; name: string; trackCount: number | null }
  >();
  for (const entry of playlists) {
    const playlist = unwrapPlaylist(entry);
    const normalized = {
      id: getPlaylistId(playlist),
      name: String(playlist.title || "").trim(),
      trackCount:
        Array.isArray(playlist.track) && playlist.track.length > 0 ? playlist.track.length : null,
    };
    if (normalized.id && normalized.name && !normalizedPlaylists.has(normalized.id)) {
      normalizedPlaylists.set(normalized.id, normalized);
    }
  }
  for (const playlist of generatedPlaylists) {
    if (playlist.id && playlist.name && !normalizedPlaylists.has(playlist.id)) {
      normalizedPlaylists.set(playlist.id, playlist);
    }
  }
  return [...normalizedPlaylists.values()];
};

const unavailable = () =>
  Object.assign(new Error("No current ListenBrainz mix"), {
    statusCode: 404,
    code: "PLAYLIST_NOT_FOUND",
  });

export async function weeklyEditions(userId: number) {
  const username = getListenHistory(userId).listenbrainz;
  if (!username) return [];
  const profile = createHash("sha256").update(username.toLowerCase()).digest("hex").slice(0, 16);
  const entries = await fetchPlaylistPages({ username, path: "/createdfor" });
  return getLatestGeneratedPlaylists(entries).map(({ sourceType, name, timestamp, id }) => ({
    id: sourceType + "." + profile,
    name,
    timestamp,
    playlistId: id,
  }));
}

export async function loadWeeklyEdition(
  edition: Awaited<ReturnType<typeof weeklyEditions>>[number],
) {
  const payload = await listenbrainzRequest(
    "/1/playlist/" + edition.playlistId,
    {},
    { ttlSeconds: 3600 },
  );
  const parsed = parseListenBrainzPlaylist(payload);
  if (!parsed.tracks.length) throw unavailable();
  return { ...parsed, ...edition };
}

export async function weeklyMix(userId: number, id: string) {
  const edition = (await weeklyEditions(userId)).find((item) => item.id === id);
  if (!edition) throw unavailable();
  return loadWeeklyEdition(edition);
}

export const listenbrainzPlaylistClient = {
  async listPlaylists(userId: number | undefined) {
    const connection = getConnection(userId);
    const username = String(connection.displayName || "").trim();
    if (!username) {
      const error: CodedError = new Error("ListenBrainz connection has no username");
      error.statusCode = 502;
      throw error;
    }

    const playlists = await fetchPlaylistPages({ username, token: connection.token, path: "" });
    const generatedPlaylists = getLatestGeneratedPlaylists(
      await fetchPlaylistPages({ username, token: connection.token, path: "/createdfor" }),
    );
    const merged = collectListedPlaylists(
      playlists,
      generatedPlaylists.map(({ timestamp: _timestamp, ...item }) => item),
    );
    const playlistsWithCounts = await Promise.all(
      merged.map(async (playlist) => {
        if (playlist.trackCount != null) return playlist;
        try {
          return {
            ...playlist,
            trackCount: await fetchPlaylistTrackCount({
              playlistId: playlist.id,
              token: connection.token,
            }),
          };
        } catch {
          return playlist;
        }
      }),
    );
    return {
      user: username,
      playlists: playlistsWithCounts,
    };
  },

  async getGeneratedPlaylistTracks(userId: number | undefined, sourceType: string) {
    const connection = getConnection(userId);
    const username = String(connection.displayName || "").trim();
    if (!username) throw unavailable();
    const type = getGeneratedPlaylistTypeOrThrow(sourceType);
    const entries = await fetchPlaylistPages({
      username,
      token: connection.token,
      path: "/createdfor",
    });
    const playlist = getLatestGeneratedPlaylists(entries).find(
      (candidate) => candidate.sourceType === type,
    );
    if (!playlist) {
      const error: CodedError = new Error(`No current ListenBrainz ${type} playlist was found`);
      error.statusCode = 404;
      throw error;
    }
    return this.getPlaylistTracks(userId, playlist.id);
  },

  async getPlaylistTracks(userId: number | undefined, playlistId: string) {
    const connection = getConnection(userId);
    const id = validatePlaylistId(playlistId);
    const payload = await listenbrainzRequest(
      `/1/playlist/${encodeURIComponent(id)}`,
      {},
      { token: connection.token, baseUrl: LISTENBRAINZ_API },
    );
    const artworkUrl = unwrapPlaylist(v.parse(listenbrainzPlaylistEntrySchema, payload)).image;
    return {
      ...parseListenBrainzPlaylist(payload),
      ...(typeof artworkUrl === "string" && /^https?:\/\//i.test(artworkUrl) && { artworkUrl }),
    };
  },
};
