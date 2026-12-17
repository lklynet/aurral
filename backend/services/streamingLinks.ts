import { decode } from "html-entities";
import * as v from "valibot";
import { isOwnKey } from "../../lib/ownKey.ts";
import { HttpError } from "../../lib/http.ts";
import { deezerErrorSchema, deezerSend } from "./apiClients/deezer.ts";
import createCache from "./apiClients/simpleCache.ts";
import { resolveArtistAndAlbumMbids } from "./apiClients/index.ts";
import {
  getAlbumByMbid,
  getAlbumTracksByAlbumMbid,
  getArtistByMbid,
  lookupIds,
} from "./providers/metadataProvider.ts";
import { matchTrackByTitle } from "./downloadJobs/trackSearchContext.ts";
import { lenient, lenientText, readOne } from "./integrationData.ts";

const REQUEST_TIMEOUT_MS = 10_000;
const LOOKUP_CACHE_TTL_SECONDS = 24 * 60 * 60;
const DEEZER_NO_DATA_CODE = 800;
const DEEZER_QUOTA_CODE = 4;

const lookupCache = createCache<LinkLookup>(LOOKUP_CACHE_TTL_SECONDS, 2000);

const SERVICE_NAMES = {
  spotify: "Spotify",
  appleMusic: "Apple Music",
  youtubeMusic: "YouTube Music",
  tidal: "TIDAL",
  deezer: "Deezer",
  bandcamp: "Bandcamp",
  songlink: "song.link",
};

const BANDCAMP_RESERVED_SUBDOMAINS = new Set(["www", "daily", "bandcamp", "music"]);

const LINK_HOSTS = new Map<string, Source>([
  ["open.spotify.com", "spotify"],
  ["music.apple.com", "appleMusic"],
  ["music.youtube.com", "youtubeMusic"],
  ["tidal.com", "tidal"],
  ["www.tidal.com", "tidal"],
  ["listen.tidal.com", "tidal"],
  ["deezer.com", "deezer"],
  ["www.deezer.com", "deezer"],
  ["song.link", "songlink"],
  ["album.link", "songlink"],
]);

const KINDS = { album: "album", track: "track", song: "track", artist: "artist" } as const;

function linkKind(value: string | undefined) {
  const key = value?.toLowerCase();
  return key && isOwnKey(KINDS, key) ? KINDS[key] : null;
}

function kindLink(match: RegExpMatchArray | null) {
  const kind = linkKind(match?.[1]);
  const id = match?.[2];
  return kind && id ? { kind, id } : null;
}

type Source = keyof typeof SERVICE_NAMES;
type LinkKind = (typeof KINDS)[keyof typeof KINDS];

interface ParsedLink {
  kind: LinkKind | null;
  id: string;
  country?: string;
  path?: string;
  pageUrl?: string;
}

interface StreamingLink extends ParsedLink {
  source: Source;
  cacheKey: string;
}

interface LinkLookup {
  kind: LinkKind | null;
  artistName: string | null;
  albumTitle?: string | null;
  trackTitle?: string | null;
  deezerAlbumId?: string | number | null;
}

const lenientList = <Item extends v.GenericSchema>(item: Item) =>
  lenient(v.array(v.fallback(item, {})));

const nextDataSchema = v.fallback(
  v.looseObject({
    props: lenient(
      v.looseObject({
        pageProps: lenient(
          v.looseObject({
            error: v.optional(v.unknown()),
            pageData: lenient(
              v.looseObject({
                entityData: lenient(
                  v.looseObject({ type: lenientText, artistName: lenientText, title: lenientText }),
                ),
                sections: lenientList(
                  v.looseObject({
                    links: lenientList(v.looseObject({ platform: lenientText, url: lenientText })),
                  }),
                ),
              }),
            ),
          }),
        ),
      }),
    ),
  }),
  {},
);

const jsonLdItemSchema = v.fallback(
  v.looseObject({
    "@id": lenientText,
    name: lenientText,
    byArtist: lenientList(v.looseObject({ name: lenientText })),
    inAlbum: lenient(v.looseObject({ name: lenientText })),
  }),
  {},
);

const deezerLinkSchema = v.looseObject({
  id: v.number(),
  name: v.optional(v.string()),
  title: v.optional(v.string()),
  artist: v.optional(v.looseObject({ name: v.optional(v.string()) })),
  album: v.optional(v.looseObject({ title: v.optional(v.string()), id: v.optional(v.number()) })),
});

const appleLookupSchema = v.fallback(
  v.looseObject({
    results: lenientList(
      v.looseObject({
        wrapperType: lenientText,
        artistName: lenientText,
        collectionName: lenientText,
        trackName: lenientText,
      }),
    ),
  }),
  {},
);

const spotifyOembedSchema = v.fallback(v.looseObject({ title: lenientText }), {});

const linkError = (message: string, statusCode: number, code: string) =>
  Object.assign(new Error(message), { statusCode, code });

const unsupportedLink = () =>
  linkError(
    "Enter a Spotify, Apple Music, YouTube Music, TIDAL, Deezer, Bandcamp, or song.link album, track, or artist link",
    400,
    "LINK_UNSUPPORTED",
  );

const notFound = (source: Source) =>
  linkError(`${SERVICE_NAMES[source]} could not find this link`, 404, "LINK_NOT_FOUND");

const unavailable = (source: Source, detail = "could not be reached") =>
  linkError(`${SERVICE_NAMES[source]} ${detail}`, 502, "LINK_SERVICE_UNAVAILABLE");

const parsers: Record<Source, (url: URL) => ParsedLink | null> = {
  spotify(url) {
    return kindLink(
      url.pathname.match(
        /^\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/)?(album|track|artist)\/([A-Za-z0-9]{22})\/?$/i,
      ),
    );
  },
  appleMusic(url) {
    const match = url.pathname.match(
      /^\/(?:([a-z]{2})\/)?(album|song|artist)\/(?:[^/]+\/)?(\d+)\/?$/i,
    );
    if (!match) return null;
    const [, countryCode, type, id] = match;
    const country = (countryCode || "us").toLowerCase();
    const trackId = url.searchParams.get("i");
    if (type?.toLowerCase() === "album" && trackId) {
      return /^\d+$/.test(trackId) ? { kind: "track", id: trackId, country } : null;
    }
    const kind = linkKind(type);
    return kind && id ? { kind, id, country } : null;
  },
  youtubeMusic(url) {
    const path = url.pathname.replace(/\/$/, "");
    const videoId = url.searchParams.get("v");
    if (path === "/watch" && videoId && /^[A-Za-z0-9_-]{11}$/.test(videoId)) {
      return { kind: "track", id: videoId, path: `/watch?v=${videoId}` };
    }
    const listId = url.searchParams.get("list");
    if (path === "/playlist" && listId && /^OLAK5uy_[A-Za-z0-9_-]{1,100}$/.test(listId)) {
      return { kind: "album", id: listId, path: `/playlist?list=${listId}` };
    }
    const channelId = path.match(/^\/channel\/(UC[A-Za-z0-9_-]{22})$/)?.[1];
    return channelId ? { kind: "artist", id: channelId, path: `/channel/${channelId}` } : null;
  },
  tidal(url) {
    return kindLink(url.pathname.match(/^\/(?:browse\/)?(album|track|artist)\/(\d+)(?:\/u)?\/?$/i));
  },
  deezer(url) {
    return kindLink(
      url.pathname.match(/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(album|track|artist)\/(\d+)\/?$/i),
    );
  },
  bandcamp(url) {
    const subMatch = url.hostname.toLowerCase().match(/^([a-z0-9][a-z0-9-]{0,62})\.bandcamp\.com$/);
    const subdomain = subMatch?.[1];
    if (!subdomain || BANDCAMP_RESERVED_SUBDOMAINS.has(subdomain)) return null;
    const path = url.pathname.replace(/\/+$/, "");
    if (!path || path === "/music" || path === "/releases") {
      return { kind: "artist", id: subdomain, pageUrl: `https://${subdomain}.bandcamp.com` };
    }
    const item = path.match(/^\/(album|track)\/([a-z0-9_-]+)$/i);
    if (!item?.[1] || !item[2]) return null;
    const kind = linkKind(item[1]);
    const slug = item[2].toLowerCase();
    return kind
      ? {
          kind,
          id: `${subdomain}/${slug}`,
          pageUrl: `https://${subdomain}.bandcamp.com/${kind}/${slug}`,
        }
      : null;
  },
  songlink(url) {
    const match = url.pathname.match(/^\/([A-Za-z0-9_-]{1,64})(?:\/([A-Za-z0-9_-]{1,64}))?\/?$/);
    if (!match) return null;
    const path = `/${match.slice(1).filter(Boolean).join("/")}`;
    return { kind: null, id: `${url.hostname}${path}`, pageUrl: `https://${url.hostname}${path}` };
  },
};

function resolveSourceHost(hostname: string): Source | undefined {
  const lower = hostname.toLowerCase();
  const direct = LINK_HOSTS.get(lower);
  if (direct) return direct;
  if (lower.endsWith(".bandcamp.com")) return "bandcamp";
  return undefined;
}

function parseStreamingLink(value: unknown): StreamingLink {
  let url;
  try {
    url = new URL(String(value || "").trim());
  } catch {
    throw unsupportedLink();
  }
  const source = resolveSourceHost(url.hostname);
  if (
    !source ||
    !["https:", "http:"].includes(url.protocol) ||
    url.port ||
    url.username ||
    url.password
  ) {
    throw unsupportedLink();
  }
  const parsed = parsers[source](url);
  if (!parsed) throw unsupportedLink();
  return {
    source,
    ...parsed,
    cacheKey: [source, parsed.kind || "page", parsed.id, parsed.country].filter(Boolean).join(":"),
  };
}

async function fetchUpstream(
  source: Source,
  url: string | URL,
  {
    accept = "application/json",
    headers = {},
  }: { accept?: string; headers?: Record<string, string> } = {},
) {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Accept: accept, ...headers },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw unavailable(source);
  }
  if (response.status === 404) throw notFound(source);
  if (response.status === 429) {
    throw linkError(
      `${SERVICE_NAMES[source]} is rate limiting requests; try again later`,
      429,
      "LINK_SERVICE_RATE_LIMITED",
    );
  }
  if (!response.ok) throw unavailable(source, `request failed (${response.status})`);
  try {
    return await response.text();
  } catch {
    throw unavailable(source);
  }
}

async function fetchJson(source: Source, url: string | URL): Promise<unknown> {
  const text = await fetchUpstream(source, url);
  try {
    return JSON.parse(text);
  } catch {
    throw unavailable(source, "returned an unreadable response");
  }
}

const fetchHtml = (source: Source, url: string) =>
  fetchUpstream(source, url, { accept: "text/html", headers: { "Accept-Language": "en" } });

const clean = (value: unknown) => {
  const text = decode(String(value ?? "")).trim();
  return text || null;
};

function readMetaTags(html: string) {
  const tags: Record<string, string | null> = {};
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attributes = Object.fromEntries(
      [...tag.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)].map(([, name = "", value]) => [
        name.toLowerCase(),
        value,
      ]),
    );
    const key = attributes.property || attributes.name;
    if (key && attributes.content != null && !(key in tags)) tags[key] = clean(attributes.content);
  }
  return tags;
}

function readJsonLd(html: string) {
  const items: v.InferOutput<typeof jsonLdItemSchema>[] = [];
  for (const [, body = ""] of html.matchAll(
    /<script\b[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    try {
      const parsed: unknown = JSON.parse(body);
      const entries: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
      items.push(...entries.map((entry) => v.parse(jsonLdItemSchema, entry)));
    } catch {
      continue;
    }
  }
  return items;
}

function readNextData(html: string) {
  const json = html.match(/<script\b[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i)?.[1];
  if (!json) return null;
  try {
    return v.parse(nextDataSchema, JSON.parse(json));
  } catch {
    return null;
  }
}

async function lookupDeezer({ kind, id }: StreamingLink) {
  const response = await deezerSend(`/${kind}/${id}`, { timeoutMs: REQUEST_TIMEOUT_MS }).catch(
    (error: unknown) => {
      if (!(error instanceof HttpError)) throw error;
      const status = error.response?.status;
      if (status === 404) throw notFound("deezer");
      if (status === 429) {
        throw linkError(
          "Deezer is rate limiting requests; try again later",
          429,
          "LINK_SERVICE_RATE_LIMITED",
        );
      }
      throw unavailable("deezer", status ? `request failed (${status})` : undefined);
    },
  );
  if (!response || typeof response !== "object") {
    throw unavailable("deezer", "returned an unreadable response");
  }
  const failure = v.safeParse(deezerErrorSchema, response);
  if (failure.success) {
    const { code } = failure.output.error;
    if (code === DEEZER_NO_DATA_CODE) throw notFound("deezer");
    if (code === DEEZER_QUOTA_CODE) {
      throw linkError(
        "Deezer is rate limiting requests; try again later",
        429,
        "LINK_SERVICE_RATE_LIMITED",
      );
    }
    throw unavailable("deezer", "returned an error");
  }
  const body = readOne(deezerLinkSchema, response, { service: "Deezer", endpoint: `/${kind}` });
  if (kind === "artist") return { kind, artistName: clean(body.name) };
  if (kind === "album") {
    return {
      kind,
      artistName: clean(body.artist?.name),
      albumTitle: clean(body.title),
      deezerAlbumId: body.id,
    };
  }
  return {
    kind,
    artistName: clean(body.artist?.name),
    trackTitle: clean(body.title),
    albumTitle: clean(body.album?.title),
    deezerAlbumId: body.album?.id,
  };
}

const APPLE_WRAPPERS = { artist: "artist", album: "collection", track: "track" };

async function lookupAppleMusic({ kind, id, country }: StreamingLink) {
  if (!kind) throw notFound("appleMusic");
  const url = new URL("https://itunes.apple.com/lookup");
  url.searchParams.set("id", id);
  url.searchParams.set("country", country ?? "us");
  const body = v.parse(appleLookupSchema, await fetchJson("appleMusic", url));
  const item = (body.results ?? []).find((entry) => entry.wrapperType === APPLE_WRAPPERS[kind]);
  if (!item) throw notFound("appleMusic");
  const albumTitle = clean(String(item.collectionName || "").replace(/ - (?:Single|EP)$/, ""));
  if (kind === "artist") return { kind, artistName: clean(item.artistName) };
  if (kind === "album") return { kind, artistName: clean(item.artistName), albumTitle };
  return {
    kind,
    artistName: clean(item.artistName),
    trackTitle: clean(item.trackName),
    albumTitle,
  };
}

function parseSonglinkDeezerLink(
  sections: { links?: { platform?: string; url?: string }[] }[] | undefined,
  expectedKind: "album" | "track",
) {
  const deezerUrl = (sections ?? [])
    .flatMap((section) => section.links ?? [])
    .find((link) => link.platform === "deezer" && link.url)?.url;
  if (!deezerUrl) return null;
  try {
    const parsed = parseStreamingLink(deezerUrl);
    return parsed.source === "deezer" && parsed.kind === expectedKind ? parsed : null;
  } catch {
    return null;
  }
}

function parseSonglinkKind(entityType: string | undefined) {
  if (!entityType || !isOwnKey(KINDS, entityType)) return undefined;
  const kind = KINDS[entityType];
  return kind === "artist" ? undefined : kind;
}

function extractSonglinkEntity(source: Source, data: ReturnType<typeof readNextData>) {
  if (!data) throw unavailable(source, "returned an unreadable response");
  const pageProps = data.props?.pageProps;
  const pageData = pageProps?.pageData;
  const entity = pageData?.entityData;
  const kind = parseSonglinkKind(entity?.type);
  if (!entity || !kind) {
    if (pageProps?.error || !entity?.type) throw notFound(source);
    throw unavailable(source, "returned an unreadable response");
  }
  return { pageData, entity, kind };
}

async function lookupSonglinkPage(source: Source, pageUrl: string) {
  const { pageData, entity, kind } = extractSonglinkEntity(
    source,
    readNextData(await fetchHtml(source, pageUrl)),
  );
  const title = clean(entity.title);
  const result = {
    kind,
    artistName: clean(entity.artistName),
    ...(kind === "album" ? { albumTitle: title } : { trackTitle: title }),
  };
  const deezer = parseSonglinkDeezerLink(pageData.sections, kind);
  if (!deezer) return result;
  if (kind === "album") return { ...result, deezerAlbumId: deezer.id };
  const track = await lookupDeezer(deezer).catch(() => null);
  return track?.albumTitle
    ? { ...result, albumTitle: track.albumTitle, deezerAlbumId: track.deezerAlbumId }
    : result;
}

async function lookupSpotify({ kind, id }: StreamingLink) {
  if (kind !== "artist") {
    return lookupSonglinkPage(
      "spotify",
      `https://${kind === "album" ? "album" : "song"}.link/s/${id}`,
    );
  }
  const url = new URL("https://open.spotify.com/oembed");
  url.searchParams.set("url", `https://open.spotify.com/artist/${id}`);
  const body = v.parse(spotifyOembedSchema, await fetchJson("spotify", url));
  return { kind, artistName: clean(body.title) };
}

async function lookupTidal({ kind, id }: StreamingLink) {
  const pageUrl = `https://tidal.com/${kind}/${id}`;
  const item = readJsonLd(await fetchHtml("tidal", pageUrl)).find(
    (entry) => entry["@id"] === pageUrl,
  );
  if (!item) throw notFound("tidal");
  const artistName = kind === "artist" ? clean(item.name) : clean(item.byArtist?.[0]?.name);
  if (kind === "artist") return { kind, artistName };
  if (kind === "album") return { kind, artistName, albumTitle: clean(item.name) };
  return { kind, artistName, trackTitle: clean(item.name), albumTitle: clean(item.inAlbum?.name) };
}

async function lookupYoutubeMusic({ kind, path }: StreamingLink) {
  const tags = readMetaTags(await fetchHtml("youtubeMusic", `https://music.youtube.com${path}`));
  const title = tags["og:title"];
  if (!title) throw notFound("youtubeMusic");
  const description = tags["og:description"] || "";
  if (kind === "artist") return { kind, artistName: title };
  if (kind === "album")
    return { kind, artistName: clean(description.split(" • ")[1]), albumTitle: title };
  return { kind, artistName: clean(description), trackTitle: title };
}

function parseBandcampOgTitle(kind: LinkKind, ogTitle: string): LinkLookup | null {
  const sep = ogTitle.lastIndexOf(", by ");
  if (sep <= 0) return null;
  const title = clean(ogTitle.slice(0, sep));
  const artist = clean(ogTitle.slice(sep + 5));
  if (!title || !artist) return null;
  return kind === "album"
    ? { kind, artistName: artist, albumTitle: title }
    : { kind, artistName: artist, trackTitle: title };
}

function parseBandcampJsonLd(
  kind: LinkKind,
  item: v.InferOutput<typeof jsonLdItemSchema> | undefined,
): LinkLookup | null {
  const artistName = clean(item?.byArtist?.[0]?.name);
  const itemName = clean(item?.name);
  if (!artistName || !itemName) return null;
  if (kind === "album") return { kind, artistName, albumTitle: itemName };
  return { kind, artistName, trackTitle: itemName, albumTitle: clean(item?.inAlbum?.name) };
}

async function lookupBandcamp({ kind, pageUrl }: StreamingLink): Promise<LinkLookup> {
  if (!kind || !pageUrl) throw notFound("bandcamp");
  const html = await fetchHtml("bandcamp", pageUrl);
  const first = readJsonLd(html)[0];
  if (kind === "artist") {
    const artistName = clean(first?.name) || clean(readMetaTags(html)["og:title"]);
    if (!artistName) throw notFound("bandcamp");
    return { kind, artistName };
  }
  const parsed =
    parseBandcampJsonLd(kind, first) ||
    parseBandcampOgTitle(kind, readMetaTags(html)["og:title"] || "");
  if (!parsed) throw notFound("bandcamp");
  return parsed;
}

const lookups: Record<Source, (link: StreamingLink) => Promise<LinkLookup>> = {
  spotify: lookupSpotify,
  appleMusic: lookupAppleMusic,
  youtubeMusic: lookupYoutubeMusic,
  tidal: lookupTidal,
  deezer: lookupDeezer,
  bandcamp: lookupBandcamp,
  songlink: (link) => {
    if (!link.pageUrl) throw notFound("songlink");
    return lookupSonglinkPage("songlink", link.pageUrl);
  },
};

function catalogIdKeyForStreamingLink(link: StreamingLink): string | null {
  if (!link.kind) return null;
  if (link.source === "spotify") return `spotify-${link.kind}:${link.id}`;
  if (link.source === "appleMusic") return `apple-${link.kind}:${link.id}`;
  if (link.source === "tidal") return `tidal-${link.kind}:${link.id}`;
  if (link.source === "deezer") return `deezer-${link.kind}:${link.id}`;
  if (link.source === "bandcamp") return `bandcamp-${link.kind}:${link.id}`;
  if (link.source === "youtubeMusic" && (link.kind === "artist" || link.kind === "track")) {
    return `youtube-${link.kind}:${link.id}`;
  }
  return null;
}

async function resolveAlbumArtist(
  album: NonNullable<Awaited<ReturnType<typeof getAlbumByMbid>>>,
  fallbackMbid: string | null,
) {
  const artistMbid = fallbackMbid || album.artistId || album.artists[0]?.id || null;
  const directName = clean(album.artists[0]?.name);
  if (directName) return { artistMbid, artistName: directName };
  if (!artistMbid) return { artistMbid: null, artistName: null };
  const artist = await getArtistByMbid(artistMbid).catch(() => null);
  return { artistMbid, artistName: clean(artist?.name) };
}

async function resolveCatalogArtistLink(source: Source, artistMbid: string | null) {
  if (!artistMbid) return null;
  const artist = await getArtistByMbid(artistMbid).catch(() => null);
  const artistName = clean(artist?.name);
  if (!artistName) return null;
  return {
    kind: "artist" as const,
    artist: { name: artistName, mbid: artistMbid },
    album: null,
    track: null,
    source,
  };
}

async function resolveCatalogAlbumLink(
  source: Source,
  albumMbid: string | null,
  fallbackArtistMbid: string | null,
) {
  if (!albumMbid) return null;
  const album = await getAlbumByMbid(albumMbid).catch(() => null);
  if (!album) return null;
  const albumTitle = clean(album.title);
  const { artistMbid, artistName } = await resolveAlbumArtist(album, fallbackArtistMbid);
  if (!albumTitle || !artistName) return null;
  return {
    kind: "album" as const,
    artist: { name: artistName, mbid: artistMbid },
    album: { title: albumTitle, mbid: albumMbid },
    track: null,
    source,
  };
}

async function resolveCatalogTrackLink(
  source: Source,
  trackMbid: string | null,
  albumMbid: string | null,
  fallbackArtistMbid: string | null,
) {
  if (!trackMbid || !albumMbid) return null;
  const album = await getAlbumByMbid(albumMbid).catch(() => null);
  if (!album) return null;
  const albumTitle = clean(album.title);
  const tracks = await getAlbumTracksByAlbumMbid(albumMbid).catch(() => []);
  const wanted = trackMbid.toLowerCase();
  const track = tracks.find(
    (entry) =>
      entry.recordingId.toLowerCase() === wanted ||
      entry.oldRecordingIds.some((oldId) => oldId.toLowerCase() === wanted),
  );
  const trackTitle = clean(track?.title);
  const { artistMbid, artistName } = await resolveAlbumArtist(album, fallbackArtistMbid);
  if (!trackTitle || !artistName || !albumTitle) return null;
  return {
    kind: "track" as const,
    artist: { name: artistName, mbid: artistMbid },
    album: { title: albumTitle, mbid: albumMbid },
    track: { title: trackTitle, mbid: trackMbid },
    source,
  };
}

async function resolveViaCatalogIds(link: StreamingLink) {
  const key = catalogIdKeyForStreamingLink(link);
  if (!key || !link.kind) return null;
  const ids = await lookupIds([key]).catch(() => null);
  const match = ids?.get(key);
  if (!match) return null;
  if (link.kind === "artist") return resolveCatalogArtistLink(link.source, match.artistMbid);
  if (link.kind === "album") {
    return resolveCatalogAlbumLink(link.source, match.albumMbid, match.artistMbid);
  }
  return resolveCatalogTrackLink(link.source, match.trackMbid, match.albumMbid, match.artistMbid);
}

async function lookupLink(link: StreamingLink) {
  const cached = lookupCache.get(link.cacheKey);
  if (cached) return cached;
  const result = await lookups[link.source](link);
  if (
    !result.artistName ||
    (result.kind === "track" && !result.trackTitle) ||
    (result.kind === "album" && !result.albumTitle)
  ) {
    throw unavailable(link.source, "returned an unreadable response");
  }
  lookupCache.set(link.cacheKey, result);
  return result;
}

async function matchTrackMbid(
  albumMbid: string | null | undefined,
  trackTitle: string | null | undefined,
) {
  if (!albumMbid || !trackTitle) return null;
  const tracks: Awaited<ReturnType<typeof getAlbumTracksByAlbumMbid>> =
    await getAlbumTracksByAlbumMbid(albumMbid).catch(() => []);
  return matchTrackByTitle(tracks, trackTitle)?.recordingId || null;
}

export async function resolveStreamingLink(value: unknown) {
  const link = parseStreamingLink(value);
  const direct = await resolveViaCatalogIds(link);
  if (direct) return direct;
  const { kind, artistName, albumTitle, trackTitle, deezerAlbumId } = await lookupLink(link);
  const { artistMbid, albumMbid } = await resolveArtistAndAlbumMbids({
    artistName,
    albumName: kind === "artist" ? "" : albumTitle,
    deezerAlbumId,
    trackName: kind === "track" ? trackTitle : null,
  });
  return {
    kind,
    artist: { name: artistName, mbid: artistMbid },
    album: kind !== "artist" && albumTitle ? { title: albumTitle, mbid: albumMbid } : null,
    track:
      kind === "track"
        ? { title: trackTitle, mbid: await matchTrackMbid(albumMbid, trackTitle) }
        : null,
    source: link.source,
  };
}
