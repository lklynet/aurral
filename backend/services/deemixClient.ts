import * as v from "valibot";
import { dbOps } from "../db/helpers/index.ts";
import type { StoredIntegrations } from "../db/helpers/settings.ts";
import { normalizeBaseUrl, normalizeInteger } from "./usenetClientCommon.ts";
import { http, type HttpOptions } from "../../lib/http.ts";
import { asAppError } from "../../lib/errors.ts";
import { lenient, lenientCount, lenientText, oneOrMany } from "./integrationData.ts";

type DeemixConfig = NonNullable<StoredIntegrations["deemix"]>;

const deemixUserSchema = v.looseObject({
  name: lenientText,
  can_stream_lossless: lenient(v.boolean()),
  can_stream_hq: lenient(v.boolean()),
});
type DeemixUser = v.InferOutput<typeof deemixUserSchema>;

const deemixConnectResponseSchema = v.fallback(
  v.looseObject({
    autologin: lenient(v.boolean()),
    deezerAvailable: lenient(v.boolean()),
    singleUser: lenient(v.looseObject({ arl: lenient(v.nullish(v.string())) })),
    update: lenient(v.looseObject({ deemixVersion: lenientText })),
    currentUser: lenient(deemixUserSchema),
  }),
  {},
);
type DeemixConnectResponse = v.InferOutput<typeof deemixConnectResponseSchema>;

const deemixArtistSchema = v.looseObject({ name: lenientText });
const deemixAlbumRefSchema = v.looseObject({
  id: lenientCount,
  title: lenientText,
  link: lenientText,
});
const deemixTrackSchema = v.looseObject({
  id: lenientCount,
  title: lenientText,
  link: lenientText,
  duration: lenient(v.number()),
  readable: lenient(v.boolean()),
  artist: lenient(deemixArtistSchema),
  album: lenient(deemixAlbumRefSchema),
});
type DeemixTrack = v.InferOutput<typeof deemixTrackSchema>;

const deemixAlbumTrackSchema = v.looseObject({
  id: lenientCount,
  title: lenientText,
  link: lenientText,
  duration: lenient(v.number()),
  readable: lenient(v.boolean()),
  artist: lenient(deemixArtistSchema),
  album: lenient(deemixAlbumRefSchema),
  type: lenientText,
  track_position: lenient(v.number()),
  disk_number: lenient(v.number()),
});
type DeemixAlbumTrack = v.InferOutput<typeof deemixAlbumTrackSchema>;

const deemixAlbumSchema = v.looseObject({
  id: lenientCount,
  title: lenientText,
  link: lenientText,
  artist: lenient(deemixArtistSchema),
});
type DeemixAlbum = v.InferOutput<typeof deemixAlbumSchema>;

const deemixSearchResponseSchema = <Schema extends v.GenericSchema>(item: Schema) =>
  v.fallback(
    v.looseObject({
      error: lenientText,
      data: lenient(v.array(item)),
    }),
    { error: undefined, data: undefined },
  );

const deemixQueueItemSchema = v.looseObject({
  uuid: lenientText,
  status: lenientText,
  type: lenientText,
  files: lenient(v.array(v.looseObject({ path: lenientText }))),
  errors: lenient(
    v.array(
      v.nullable(
        v.union([
          v.string(),
          v.looseObject({ error: v.optional(v.unknown()), message: v.optional(v.unknown()) }),
        ]),
      ),
    ),
  ),
  failed: lenient(v.number()),
  downloaded: lenient(v.number()),
});

const deemixQueueResponseSchema = v.fallback(
  v.looseObject({
    queue: lenient(v.record(v.string(), deemixQueueItemSchema)),
  }),
  {},
);

const deemixAddToQueueResponseSchema = v.fallback(
  v.looseObject({
    result: lenient(v.boolean()),
    errid: lenientText,
    data: lenient(v.looseObject({ obj: oneOrMany(deemixQueueItemSchema) })),
  }),
  {},
);

const deemixTracklistResponseSchema = v.fallback(
  v.looseObject({
    id: lenientCount,
    title: lenientText,
    link: lenientText,
    artist: lenient(deemixArtistSchema),
    tracks: lenient(v.array(deemixAlbumTrackSchema)),
  }),
  {},
);

interface DeemixConnectionResult {
  ok: boolean;
  configured: boolean;
  connected: boolean;
  version?: string;
  warning?: boolean;
  message: string;
}

const FLAC_BITRATE = 9;
const BITRATE_OPTIONS = Object.freeze([
  Object.freeze({ value: "9", label: "FLAC" }),
  Object.freeze({ value: "3", label: "MP3 320" }),
  Object.freeze({ value: "1", label: "MP3 128" }),
]);

export const deemixSettings = Object.freeze({
  key: "deemix",
  label: "deemix",
  subtitle: "Deezer",
  enabledDefault: false,
  healthKey: "deemixConfigured",
  testRequiresEnabled: true,
  fields: Object.freeze([
    Object.freeze({ key: "enabled", label: "Enable deemix", type: "toggle" }),
    Object.freeze({
      key: "url",
      label: "Server URL",
      type: "url",
      required: true,
      section: "Connection",
      placeholder: "http://localhost:6595",
      hint: "Sign in to deemix with your ARL first.",
    }),
    Object.freeze({
      key: "bitrate",
      label: "Bitrate",
      type: "select",
      section: "Downloads",
      options: BITRATE_OPTIONS,
    }),
    Object.freeze({
      key: "priority",
      label: "Track priority",
      type: "number",
      min: 1,
      max: 1000,
      advanced: true,
    }),
    Object.freeze({
      key: "albumPriority",
      label: "Album priority",
      type: "number",
      min: 1,
      max: 1000,
      advanced: true,
      hint: "Empty uses track priority.",
    }),
  ]),
  defaults: Object.freeze({ enabled: false, url: "", bitrate: FLAC_BITRATE, priority: 15 }),
  validation: Object.freeze({ required: ["url"], url: ["url"] }),
  testConnection: true,
});

function getSettings(config: DeemixConfig | null = null) {
  const deemix = config || dbOps.getSettings().integrations.deemix || {};
  const bitrate = normalizeInteger(deemix.bitrate, FLAC_BITRATE);
  return {
    enabled: deemix.enabled === true,
    url: normalizeBaseUrl(deemix.url),
    bitrate: BITRATE_OPTIONS.some((option) => Number(option.value) === bitrate)
      ? bitrate
      : FLAC_BITRATE,
    priority: normalizeInteger(deemix.priority, 15),
  };
}

type DeemixSettings = ReturnType<typeof getSettings>;

export function buildQueueUuid(trackId: string | null | undefined, bitrate: number) {
  return `track_${String(trackId || "").trim()}_${normalizeInteger(bitrate, FLAC_BITRATE)}`;
}

// deemix downloads exactly the configured bitrate, so unlike a Soulseek or
// Usenet release its quality tier is known before anything is downloaded.
// Deezer serves 16-bit FLAC, which classifies as flac-standard.
const BITRATE_TIERS: Partial<Record<number, string>> = Object.freeze({
  9: "flac-standard",
  3: "mp3-320",
  1: "mp3-128",
});

function bitrateLabel(bitrate: number) {
  const rate = normalizeInteger(bitrate, FLAC_BITRATE);
  return BITRATE_OPTIONS.find((option) => Number(option.value) === rate)?.label || String(rate);
}

// Deezer plans gate the higher bitrates, and deemix refuses the queue instead of
// downgrading. Name the setting to change rather than echoing its error id.
export function describeBitrateSupport(currentUser: DeemixUser | undefined, bitrate: number) {
  const rate = normalizeInteger(bitrate, FLAC_BITRATE);
  if (rate === FLAC_BITRATE && currentUser?.can_stream_lossless === false) {
    return "This Deezer account cannot stream FLAC. Set Bitrate to MP3 320 or MP3 128.";
  }
  if (rate === 3 && currentUser?.can_stream_hq === false) {
    return "This Deezer account cannot stream MP3 320. Set Bitrate to MP3 128.";
  }
  return null;
}

function describeAddToQueueError(
  errid: string | undefined,
  currentUser: DeemixUser | undefined,
  bitrate: number,
) {
  const id = String(errid || "").trim();
  if (id === "CantStream") {
    return (
      describeBitrateSupport(currentUser, bitrate) ||
      `This Deezer account cannot stream at ${bitrateLabel(bitrate)}. Lower the deemix bitrate.`
    );
  }
  if (id === "NotLoggedIn") {
    return "deemix is not logged in. Sign in with your ARL in the deemix web UI.";
  }
  return `deemix rejected the download: ${id || "unknown error"}`;
}

// deemix authenticates per express-session, so every call has to reuse the
// cookie that /api/connect issues.
// ponytail: one shared session, deemix runs single-user by default.
let session: { url: string; cookie: string } = { url: "", cookie: "" };
let connectionCache: {
  checkedAt: number;
  result: DeemixConnectionResult | null;
  url: string | null;
} = {
  checkedAt: 0,
  result: null,
  url: null,
};

async function requestRaw(
  settings: DeemixSettings,
  method: string,
  path: string,
  options: Pick<HttpOptions, "query" | "body" | "timeoutMs"> = {},
): Promise<unknown> {
  if (!settings.url) throw new Error("deemix URL is required");
  const response = await http.request(`${settings.url}${path}`, {
    method,
    timeoutMs: 30000,
    ...options,
    headers: session.cookie ? { Cookie: session.cookie } : {},
  });
  const setCookie = response.headers["set-cookie"];
  if (setCookie) session.cookie = String(setCookie).split(";")[0] ?? "";
  return response.data;
}

async function request<Schema extends v.GenericSchema>(
  settings: DeemixSettings,
  method: string,
  path: string,
  schema: Schema,
  options: Pick<HttpOptions, "query" | "body" | "timeoutMs"> = {},
): Promise<v.InferOutput<Schema>> {
  return v.parse(schema, await requestRaw(settings, method, path, options));
}

function isLoggedIn(connected: DeemixConnectResponse) {
  return connected.autologin === false;
}

async function connect(settings: DeemixSettings) {
  if (session.url !== settings.url) session = { url: settings.url, cookie: "" };
  const first = await request(settings, "GET", "/api/connect", deemixConnectResponseSchema);
  const arl = String(first.singleUser?.arl || "").trim();
  if (isLoggedIn(first) || !arl) return first;
  await requestRaw(settings, "POST", "/api/loginArl", { body: { arl }, timeoutMs: 45000 });
  return request(settings, "GET", "/api/connect", deemixConnectResponseSchema);
}

async function requireSession(settings: DeemixSettings) {
  const connected = await connect(settings);
  if (!isLoggedIn(connected)) {
    throw new Error("deemix is not logged in. Sign in with your ARL in the deemix web UI.");
  }
  return connected;
}

const trimmedText = (value: unknown) => String(value || "").trim();

function normalizeTrack(entry: DeemixTrack | undefined) {
  if (!entry) return null;
  const id = trimmedText(entry.id);
  if (!id) return null;
  const albumId = trimmedText(entry.album?.id);
  const albumLink = trimmedText(entry.album?.link);
  return {
    id,
    title: trimmedText(entry.title),
    artist: trimmedText(entry.artist?.name),
    album: trimmedText(entry.album?.title),
    albumId,
    albumUrl: albumLink || (albumId ? `https://www.deezer.com/album/${albumId}` : ""),
    durationSec: normalizeInteger(entry.duration, 0),
    url: trimmedText(entry.link) || `https://www.deezer.com/track/${id}`,
    readable: entry.readable !== false,
  };
}

function normalizeAlbum(entry: DeemixAlbum | undefined) {
  const id = String(entry?.id || "").trim();
  if (!id) return null;
  return {
    id,
    title: String(entry?.title || "").trim(),
    artist: String(entry?.artist?.name || "").trim(),
    url: String(entry?.link || "").trim() || `https://www.deezer.com/album/${id}`,
  };
}

function normalizeAlbumTrack(entry: DeemixAlbumTrack | undefined) {
  const track = normalizeTrack(entry);
  if (!track) return null;
  return {
    ...track,
    trackNumber: normalizeInteger(entry?.track_position, 0) || null,
    discNumber: normalizeInteger(entry?.disk_number, 0) || null,
  };
}

export class DeemixClient {
  declare key: "deemix";
  declare name: "deemix";
  declare _config: DeemixConfig | null;

  constructor(config: DeemixConfig | null = null) {
    this.key = "deemix";
    this.name = "deemix";
    this._config = config;
  }

  updateConfig(config: DeemixConfig | null = null) {
    this._config = config;
  }

  _getSettings() {
    return getSettings(this._config);
  }

  isEnabled() {
    return this._getSettings().enabled;
  }

  isConfigured() {
    const { enabled, url } = this._getSettings();
    return enabled && !!url;
  }

  getStatus() {
    const settings = this._getSettings();
    const cached = connectionCache.url === settings.url ? connectionCache.result : null;
    return {
      enabled: settings.enabled,
      configured: this.isConfigured(),
      connected: cached?.connected === true,
    };
  }

  getQualityTierId() {
    return BITRATE_TIERS[this._getSettings().bitrate] || null;
  }

  async _probeConnection(settings: DeemixSettings): Promise<DeemixConnectionResult> {
    try {
      const connected = await connect(settings);
      const version = trimmedText(connected.update?.deemixVersion);
      const suffix = version ? ` (v${version})` : "";
      if (connected.deezerAvailable === false) {
        return {
          ok: false,
          configured: true,
          connected: true,
          version,
          message: `deemix cannot reach Deezer${suffix}`,
        };
      }
      if (!isLoggedIn(connected)) {
        return {
          ok: false,
          configured: true,
          connected: true,
          version,
          message: `deemix is reachable${suffix} but not logged in. Sign in with your ARL in the deemix web UI.`,
        };
      }
      const user = trimmedText(connected.currentUser?.name);
      const unsupportedBitrate = describeBitrateSupport(connected.currentUser, settings.bitrate);
      const connectedMessage = `deemix is connected${user ? ` as ${user}` : ""}${suffix}`;
      return {
        ok: true,
        warning: !!unsupportedBitrate,
        configured: true,
        connected: true,
        version,
        message: unsupportedBitrate
          ? `${connectedMessage}. ${unsupportedBitrate}`
          : connectedMessage,
      };
    } catch (error) {
      return {
        ok: false,
        configured: true,
        connected: false,
        message: asAppError(error)?.message || "Failed to reach deemix",
      };
    }
  }

  async testConnection({ force = false } = {}) {
    const settings = this._getSettings();
    if (!settings.enabled) {
      return { ok: false, configured: false, connected: false, message: "deemix is disabled" };
    }
    if (!settings.url) {
      return { ok: false, configured: false, connected: false, message: "deemix URL is required" };
    }
    if (
      !force &&
      connectionCache.url === settings.url &&
      connectionCache.result &&
      Date.now() - connectionCache.checkedAt < 30000
    ) {
      return connectionCache.result;
    }
    const result = await this._probeConnection(settings);
    connectionCache = { checkedAt: Date.now(), result, url: settings.url };
    return result;
  }

  async search(query: string, { limit = 10 }: { limit?: number } = {}) {
    const term = String(query || "").trim();
    if (!term) return [];
    const settings = this._getSettings();
    await requireSession(settings);
    const data = await request(
      settings,
      "GET",
      "/api/search",
      deemixSearchResponseSchema(deemixTrackSchema),
      {
        query: { term, type: "track", start: 0, nb: Math.min(Math.max(limit, 1), 50) },
        timeoutMs: 45000,
      },
    );
    if (data.error) throw new Error(`deemix search failed: ${data.error}`);
    return (Array.isArray(data.data) ? data.data : [])
      .map(normalizeTrack)
      .filter((entry) => entry !== null);
  }

  async searchAlbums(query: string, { limit = 10 }: { limit?: number } = {}) {
    const term = String(query || "").trim();
    if (!term) return [];
    const settings = this._getSettings();
    await requireSession(settings);
    const data = await request(
      settings,
      "GET",
      "/api/search",
      deemixSearchResponseSchema(deemixAlbumSchema),
      {
        query: { term, type: "album", start: 0, nb: Math.min(Math.max(limit, 1), 50) },
        timeoutMs: 45000,
      },
    );
    if (data.error) throw new Error(`deemix album search failed: ${data.error}`);
    return (Array.isArray(data.data) ? data.data : [])
      .map(normalizeAlbum)
      .filter((entry) => entry !== null);
  }

  async getAlbum(albumId: string) {
    const settings = this._getSettings();
    await requireSession(settings);
    const data = await request(
      settings,
      "GET",
      "/api/getTracklist",
      deemixTracklistResponseSchema,
      {
        query: { type: "album", id: albumId.trim() },
        timeoutMs: 45000,
      },
    );
    return {
      title: String(data.title || "").trim(),
      artist: String(data.artist?.name || "").trim(),
      tracks: (Array.isArray(data.tracks) ? data.tracks : [])
        .filter((entry) => entry.type !== "disc_separator")
        .map(normalizeAlbumTrack)
        .filter((entry) => entry !== null),
    };
  }

  // deemix names a queue item by what it downloads and the bitrate.
  queueId(type: "track" | "album", id: string) {
    return type === "track"
      ? buildQueueUuid(id, this._getSettings().bitrate)
      : `album_${id.trim()}_${this._getSettings().bitrate}`;
  }

  async addToQueue(trackUrl: string, trackId: string) {
    const url = String(trackUrl || "").trim();
    if (!url) throw new Error("deemix download requires a Deezer track URL");
    return this._addQueueItem(url, this.queueId("track", trackId));
  }

  async addAlbumToQueue(albumUrl: string, albumId: string) {
    const url = String(albumUrl || "").trim();
    if (!url) throw new Error("deemix album download requires a Deezer album URL");
    return this._addQueueItem(url, this.queueId("album", albumId));
  }

  async _addQueueItem(url: string, fallbackUuid: string) {
    const settings = this._getSettings();
    const connected = await requireSession(settings);
    const data = await request(
      settings,
      "POST",
      "/api/addToQueue",
      deemixAddToQueueResponseSchema,
      {
        body: { url, bitrate: settings.bitrate },
        timeoutMs: 60000,
      },
    );
    if (data.result !== true) {
      throw new Error(describeAddToQueueError(data.errid, connected.currentUser, settings.bitrate));
    }
    const queued = Array.isArray(data.data?.obj) ? data.data.obj[0] : data.data?.obj;
    // A track already in the queue comes back without an object, so fall back to
    // the uuid deemix derives from the track and bitrate.
    return String(queued?.uuid || "").trim() || fallbackUuid;
  }

  async getQueue() {
    const data = await request(
      this._getSettings(),
      "GET",
      "/api/getQueue",
      deemixQueueResponseSchema,
    );
    if (!data.queue || typeof data.queue !== "object") throw new Error("deemix sent no queue");
    return data.queue;
  }

  async removeFromQueue(uuid: string | null | undefined) {
    const id = String(uuid || "").trim();
    if (!id) return false;
    const settings = this._getSettings();
    await requestRaw(settings, "POST", "/api/removeFromQueue", { query: { uuid: id } });
    return true;
  }
}

export const deemixClient = new DeemixClient();
