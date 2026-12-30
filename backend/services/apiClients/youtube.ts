import * as v from "valibot";
import { assertYoutubeReady, pauseYoutube, youtubeLimited } from "./youtubeLimit.ts";
import createCache from "./simpleCache.ts";
import { lenient, lenientText, readOne } from "../integrationData.ts";
import {
  bestArtistSimilarity,
  compareRecording,
  MATCH_POLICY,
  normalizeMatchText,
} from "../trackMatching/nativeMatcher.ts";
import { parseYoutubeTitle, readYoutubeUpload } from "../trackMatching/youtubeEvidence.ts";
import { sendWorkerClientRequest } from "../downloadJobs/downloadOwnerClient.ts";
import { requestMediaWorker, shouldOffloadMedia } from "../mediaWorkerClient.ts";

const VIDEO_ID_PATTERN = /^[a-zA-Z0-9_-]{11}$/u;
const CHANNEL_ID_PATTERN = /^UC[a-zA-Z0-9_-]{22}$/u;
const TOPIC_CHANNEL = /\s*-\s*topic$/iu;
const MUSIC_VIDEO_WORDS = /\b(?:video|mv|clip)\b/iu;
const NON_MUSIC_VIDEO_WORDS =
  /\b(?:lyrics?|visuali[sz]er|official\s+audio|audio\s+only|behind\s+the\s+scenes|making\s+of|teaser|trailer|interview|reaction|tutorial|lesson|playthrough|karaoke|instrumental|sped\s+up|slowed|reverb|nightcore|8d\s+audio|live\s+(?:at|from|in|on|session|performance))\b/iu;

type YoutubeVideoResult = {
  id: string;
  title: string;
  channel: string;
  live: boolean;
};

const songResultSchema = v.object({
  id: v.string(),
  title: v.string(),
  artists: v.array(v.string()),
  album: v.nullable(v.string()),
  durationSec: v.nullable(v.number()),
  cover: v.nullable(v.string()),
});

export type YoutubeSongResult = v.InferOutput<typeof songResultSchema>;

type ArtistMusicVideo = {
  videoId: string;
  embedUrl: string;
  trackTitle: string;
};

type CachedArtistVideo = ArtistMusicVideo & {
  rawTitle: string;
};

export const youtubeVideoCache = createCache<Awaited<ReturnType<typeof findVideo>>>(24 * 3600);
export const youtubeArtistVideosCache = createCache<CachedArtistVideo[]>(24 * 3600);
const inflight = new Map<string, ReturnType<typeof findVideo>>();
const artistVideosInflight = new Map<string, Promise<CachedArtistVideo[]>>();
const YOUTUBE_REQUEST_TIMEOUT_MS = 10_000;
const YOUTUBE_FAST_SEARCH_TIMEOUT_MS = 3_000;
const YOUTUBE_RETRY_SEARCH_TIMEOUT_MS = 7_000;
const YTMUSIC_SEARCH_URL = "https://www.youtube.com/youtubei/v1/search?prettyPrint=false";
const YTMUSIC_SONG_PARAMS = "EgWKAQIIAWoMEAMQBBAJEAoQBRAV";
const YTMUSIC_CLIENT_VERSION = "1.20260101.01.00";
const YTWEB_VIDEO_PARAMS = "EgIQAQ%3D%3D";
const YTWEB_CLIENT_VERSION = "2.20260101.01.00";
const DURATION_TEXT_PATTERN = /^\d+(?::\d{2})+$/u;
const SONG_PREFETCH_TTL_MS = 5 * 60_000;
const SONG_PREFETCH_LIMIT = 64;

const webVideoResultSchema = v.object({
  id: v.string(),
  title: v.string(),
  url: v.string(),
  channel: v.string(),
  durationSec: v.nullable(v.number()),
  liveStatus: v.string(),
});

export type YoutubeWebVideoResult = v.InferOutput<typeof webVideoResultSchema>;

const ytRunSchema = v.looseObject({
  text: lenientText,
  navigationEndpoint: lenient(
    v.looseObject({
      watchEndpoint: lenient(
        v.looseObject({
          videoId: lenientText,
          watchEndpointMusicSupportedConfigs: lenient(
            v.looseObject({
              watchEndpointMusicConfig: lenient(
                v.looseObject({
                  musicVideoType: lenientText,
                }),
              ),
            }),
          ),
        }),
      ),
      browseEndpoint: lenient(
        v.looseObject({
          browseId: lenientText,
          browseEndpointContextSupportedConfigs: lenient(
            v.looseObject({
              browseEndpointContextMusicConfig: lenient(
                v.looseObject({
                  pageType: lenientText,
                }),
              ),
            }),
          ),
        }),
      ),
    }),
  ),
});

const ytTextRunsSchema = v.looseObject({
  runs: lenient(v.array(ytRunSchema)),
});

const ytSongItemSchema = v.looseObject({
  playlistItemData: lenient(v.looseObject({ videoId: lenientText })),
  thumbnail: lenient(
    v.looseObject({
      musicThumbnailRenderer: lenient(
        v.looseObject({
          thumbnail: lenient(
            v.looseObject({
              thumbnails: lenient(v.array(v.looseObject({ url: lenientText }))),
            }),
          ),
        }),
      ),
    }),
  ),
  flexColumns: lenient(
    v.array(
      v.looseObject({
        musicResponsiveListItemFlexColumnRenderer: lenient(
          v.looseObject({
            text: lenient(ytTextRunsSchema),
          }),
        ),
      }),
    ),
  ),
});

const ytMusicSearchResponseSchema = v.looseObject({
  contents: lenient(
    v.looseObject({
      tabbedSearchResultsRenderer: lenient(
        v.looseObject({
          tabs: lenient(
            v.array(
              v.looseObject({
                tabRenderer: lenient(
                  v.looseObject({
                    selected: lenient(v.boolean()),
                    content: lenient(
                      v.looseObject({
                        sectionListRenderer: lenient(
                          v.looseObject({
                            contents: lenient(
                              v.array(
                                v.looseObject({
                                  musicShelfRenderer: lenient(
                                    v.looseObject({
                                      title: lenient(ytTextRunsSchema),
                                      contents: lenient(
                                        v.array(
                                          v.looseObject({
                                            musicResponsiveListItemRenderer:
                                              lenient(ytSongItemSchema),
                                          }),
                                        ),
                                      ),
                                    }),
                                  ),
                                }),
                              ),
                            ),
                          }),
                        ),
                      }),
                    ),
                  }),
                ),
              }),
            ),
          ),
        }),
      ),
    }),
  ),
});

type YtRun = v.InferOutput<typeof ytRunSchema>;
type YtSongItem = v.InferOutput<typeof ytSongItemSchema>;

function parseDurationText(details: string[]) {
  for (let index = details.length - 1; index >= 0; index -= 1) {
    const value = details[index]?.trim() ?? "";
    if (!DURATION_TEXT_PATTERN.test(value)) continue;
    const seconds = value.split(":").reduce((total, part) => total * 60 + Number(part), 0);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
  }
  return null;
}

function isAlbumBrowseRun(run: YtRun) {
  const endpoint = run.navigationEndpoint?.browseEndpoint;
  const pageType =
    endpoint?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType;
  return pageType === "MUSIC_PAGE_TYPE_ALBUM" || Boolean(endpoint?.browseId?.startsWith("MPREb_"));
}

function readFlexColumnRuns(item: YtSongItem, index: number): YtRun[] {
  return item.flexColumns?.[index]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs ?? [];
}

function readWatchEndpoint(runs: YtRun[]) {
  return runs.find((run) => run.navigationEndpoint?.watchEndpoint)?.navigationEndpoint
    ?.watchEndpoint;
}

function readSongCover(item: YtSongItem): string | null {
  const thumbs = item.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails ?? [];
  const coverUrl = thumbs.at(-1)?.url || thumbs[0]?.url || "";
  return coverUrl ? coverUrl.replace(/=w\d+-h\d+/u, "=w1200-h1200") : null;
}

function readSongArtists(details: string[]) {
  const bullet = details.indexOf(" • ");
  return details.slice(0, Math.max(bullet, 0)).filter((name) => name !== ", " && name !== " & ");
}

function isNonSongWatch(watch: ReturnType<typeof readWatchEndpoint>) {
  const videoType =
    watch?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig?.musicVideoType;
  return Boolean(videoType && videoType !== "MUSIC_VIDEO_TYPE_ATV");
}

function joinRunText(runs: YtRun[]) {
  return runs.map((run) => run.text ?? "").join("");
}

function parseSongItem(item: YtSongItem): YoutubeSongResult | null {
  const titleRuns = readFlexColumnRuns(item, 0);
  const watch = readWatchEndpoint(titleRuns);
  if (isNonSongWatch(watch)) return null;
  const id = item.playlistItemData?.videoId || watch?.videoId || "";
  const title = joinRunText(titleRuns);
  if (!id || !title) return null;
  const detailRuns = readFlexColumnRuns(item, 1);
  const details = detailRuns.map((run) => run.text ?? "");
  return {
    id,
    title,
    artists: readSongArtists(details),
    album: detailRuns.find(isAlbumBrowseRun)?.text ?? null,
    durationSec: parseDurationText(details),
    cover: readSongCover(item),
  };
}

function isSongsShelf(titleRuns: YtRun[] | undefined) {
  return (
    joinRunText(titleRuns ?? [])
      .trim()
      .toLowerCase() === "songs"
  );
}

function readSelectedTabSections(parsed: v.InferOutput<typeof ytMusicSearchResponseSchema>) {
  const tabs = parsed.contents?.tabbedSearchResultsRenderer?.tabs ?? [];
  const tab =
    tabs.find((entry) => entry.tabRenderer?.selected)?.tabRenderer ?? tabs[0]?.tabRenderer;
  return tab?.content?.sectionListRenderer?.contents ?? [];
}

function readSongShelfItems(parsed: v.InferOutput<typeof ytMusicSearchResponseSchema>) {
  const shelves = readSelectedTabSections(parsed)
    .map((section) => section.musicShelfRenderer)
    .filter((shelf): shelf is NonNullable<typeof shelf> => Boolean(shelf));
  const songShelf = shelves.find((shelf) => isSongsShelf(shelf.title?.runs)) ?? shelves[0];
  return songShelf?.contents ?? [];
}

async function fetchWithFastTimeoutRetry(
  url: string,
  init: Omit<RequestInit, "signal">,
  timeoutMs = YOUTUBE_REQUEST_TIMEOUT_MS,
) {
  const search = async (timeout: number) => {
    assertYoutubeReady();
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeout) });
    if (response.status === 429) {
      pauseYoutube();
      assertYoutubeReady();
    }
    return response;
  };
  const firstTimeout = Math.min(timeoutMs, YOUTUBE_FAST_SEARCH_TIMEOUT_MS);
  try {
    return await search(firstTimeout);
  } catch (error) {
    const remaining = Math.min(timeoutMs - firstTimeout, YOUTUBE_RETRY_SEARCH_TIMEOUT_MS);
    if (error instanceof Error && error.name === "TimeoutError" && remaining > 0) {
      return search(remaining);
    }
    throw error;
  }
}

async function fetchYoutubeMusicSongs(query: string): Promise<YoutubeSongResult[]> {
  const response = await fetchWithFastTimeoutRetry(YTMUSIC_SEARCH_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://music.youtube.com",
    },
    body: JSON.stringify({
      context: {
        client: {
          clientName: "WEB_REMIX",
          clientVersion: YTMUSIC_CLIENT_VERSION,
          hl: "en",
          gl: "US",
        },
      },
      query,
      params: YTMUSIC_SONG_PARAMS,
    }),
  });
  if (!response.ok) {
    throw new Error(`YouTube Music search returned HTTP ${response.status}`);
  }
  const parsed = readOne(ytMusicSearchResponseSchema, await response.json(), {
    service: "YouTube Music",
    endpoint: "/youtubei/v1/search",
  });
  return readSongShelfItems(parsed).flatMap((entry) => {
    const item = entry.musicResponsiveListItemRenderer;
    const song = item ? parseSongItem(item) : null;
    return song ? [song] : [];
  });
}

// The main server searches ahead of a download, which then runs in a worker process.
const askMainServer = (method: string, args: unknown[]) =>
  process.env.AURRAL_BACKGROUND_WORKER_GROUP
    ? sendWorkerClientRequest(method, args, YOUTUBE_REQUEST_TIMEOUT_MS, "YouTube").catch(() => null)
    : null;

async function searchSongs(query: string) {
  const reply = await askMainServer("ytdlp:songSearch", [query]);
  const started = v.parse(v.nullable(v.array(songResultSchema)), reply);
  return started ?? fetchYoutubeMusicSongs(query);
}

const prefetchedSongSearches = new Map<
  string,
  { expiresAt: number; promise: Promise<YoutubeSongResult[] | null> }
>();

export function clearPrefetchedYoutubeSongSearches() {
  prefetchedSongSearches.clear();
}

export function prefetchYoutubeSongSearch(
  query: string,
): Promise<YoutubeSongResult[] | null> | null {
  const trimmed = query.trim();
  if (!trimmed || youtubeLimited()) return null;
  const now = Date.now();
  const existing = prefetchedSongSearches.get(trimmed);
  if (existing && existing.expiresAt > now) return existing.promise;
  if (prefetchedSongSearches.size >= SONG_PREFETCH_LIMIT) {
    const oldest = prefetchedSongSearches.keys().next().value;
    if (oldest !== undefined) prefetchedSongSearches.delete(oldest);
  }
  const promise = searchSongs(trimmed).catch(() => null);
  prefetchedSongSearches.set(trimmed, { expiresAt: now + SONG_PREFETCH_TTL_MS, promise });
  return promise;
}

const ytWebTextSchema = v.looseObject({
  simpleText: lenientText,
  runs: lenient(v.array(v.looseObject({ text: lenientText }))),
});

const ytWebBadgeSchema = v.looseObject({
  metadataBadgeRenderer: lenient(
    v.looseObject({
      label: lenientText,
      style: lenientText,
    }),
  ),
});

const ytWebVideoRendererSchema = v.looseObject({
  videoId: lenientText,
  title: lenient(ytWebTextSchema),
  ownerText: lenient(ytWebTextSchema),
  shortBylineText: lenient(ytWebTextSchema),
  lengthText: lenient(ytWebTextSchema),
  badges: lenient(v.array(ytWebBadgeSchema)),
});

const ytWebSectionItemSchema = v.looseObject({
  videoRenderer: lenient(ytWebVideoRendererSchema),
});

const ytWebSearchResponseSchema = v.looseObject({
  contents: lenient(
    v.looseObject({
      twoColumnSearchResultsRenderer: lenient(
        v.looseObject({
          primaryContents: lenient(
            v.looseObject({
              sectionListRenderer: lenient(
                v.looseObject({
                  contents: lenient(
                    v.array(
                      v.looseObject({
                        itemSectionRenderer: lenient(
                          v.looseObject({
                            contents: lenient(v.array(ytWebSectionItemSchema)),
                          }),
                        ),
                      }),
                    ),
                  ),
                }),
              ),
            }),
          ),
        }),
      ),
    }),
  ),
});

type YtWebText = v.InferOutput<typeof ytWebTextSchema>;
type YtWebVideoRenderer = v.InferOutput<typeof ytWebVideoRendererSchema>;

function readWebText(field: YtWebText | undefined) {
  if (!field) return "";
  if (field.simpleText) return field.simpleText.trim();
  return (field.runs ?? [])
    .map((run) => run.text ?? "")
    .join("")
    .trim();
}

function isWebVideoLive(renderer: YtWebVideoRenderer, durationSec: number | null) {
  const badges = renderer.badges ?? [];
  const hasLiveBadge = badges.some((badge) =>
    /\blive\b/iu.test(
      `${badge.metadataBadgeRenderer?.label ?? ""} ${badge.metadataBadgeRenderer?.style ?? ""}`,
    ),
  );
  return hasLiveBadge || durationSec === null;
}

function parseWebVideoRenderer(renderer: YtWebVideoRenderer): YoutubeWebVideoResult | null {
  const id = renderer.videoId?.trim() ?? "";
  const title = readWebText(renderer.title);
  if (!id || !title) return null;
  const channel = readWebText(renderer.ownerText) || readWebText(renderer.shortBylineText);
  const lengthText = readWebText(renderer.lengthText);
  const durationSec = lengthText ? parseDurationText([lengthText]) : null;
  return {
    id,
    title,
    url: `https://www.youtube.com/watch?v=${id}`,
    channel,
    durationSec,
    liveStatus: isWebVideoLive(renderer, durationSec) ? "is_live" : "",
  };
}

function readWebSearchSections(parsed: v.InferOutput<typeof ytWebSearchResponseSchema>) {
  return (
    parsed.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer
      ?.contents ?? []
  );
}

function collectWebVideoResults(
  parsed: v.InferOutput<typeof ytWebSearchResponseSchema>,
  limit: number,
) {
  const results: YoutubeWebVideoResult[] = [];
  for (const section of readWebSearchSections(parsed)) {
    for (const entry of section.itemSectionRenderer?.contents ?? []) {
      const video = entry.videoRenderer ? parseWebVideoRenderer(entry.videoRenderer) : null;
      if (!video) continue;
      results.push(video);
      if (results.length >= limit) return results;
    }
  }
  return results;
}

async function fetchYoutubeWebVideos(
  query: string,
  limit: number,
  timeoutMs = YOUTUBE_REQUEST_TIMEOUT_MS,
): Promise<YoutubeWebVideoResult[]> {
  const response = await fetchWithFastTimeoutRetry(
    YTMUSIC_SEARCH_URL,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://www.youtube.com",
        referer: "https://www.youtube.com/",
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: "WEB",
            clientVersion: YTWEB_CLIENT_VERSION,
            hl: "en",
            gl: "US",
          },
        },
        query,
        params: YTWEB_VIDEO_PARAMS,
      }),
    },
    timeoutMs,
  );
  if (!response.ok) {
    throw new Error(`YouTube video search returned HTTP ${response.status}`);
  }
  const parsed = readOne(ytWebSearchResponseSchema, await response.json(), {
    service: "YouTube",
    endpoint: "/youtubei/v1/search",
  });
  return collectWebVideoResults(parsed, limit);
}

async function searchWebVideos(query: string, limit: number, timeoutMs?: number) {
  const reply = await askMainServer("ytdlp:videoSearch", [query, limit]);
  const started = v.parse(v.nullable(v.array(webVideoResultSchema)), reply);
  return started?.slice(0, limit) ?? fetchYoutubeWebVideos(query, limit, timeoutMs);
}

const prefetchedWebVideoSearches = new Map<
  string,
  { expiresAt: number; limit: number; promise: Promise<YoutubeWebVideoResult[] | null> }
>();

export function clearPrefetchedYoutubeWebVideoSearches() {
  prefetchedWebVideoSearches.clear();
}

export function prefetchYoutubeWebVideoSearch(
  query: string,
  limit = 5,
): Promise<YoutubeWebVideoResult[] | null> | null {
  const trimmed = query.trim();
  if (!trimmed || youtubeLimited()) return null;
  const now = Date.now();
  const existing = prefetchedWebVideoSearches.get(trimmed);
  if (existing && existing.expiresAt > now && existing.limit >= limit) {
    return existing.promise.then((items) => (items ? items.slice(0, limit) : null));
  }
  if (prefetchedWebVideoSearches.size >= SONG_PREFETCH_LIMIT) {
    const oldest = prefetchedWebVideoSearches.keys().next().value;
    if (oldest !== undefined) prefetchedWebVideoSearches.delete(oldest);
  }
  const promise = searchWebVideos(trimmed, limit).catch(() => null);
  prefetchedWebVideoSearches.set(trimmed, {
    expiresAt: now + SONG_PREFETCH_TTL_MS,
    limit,
    promise,
  });
  return promise;
}

export function takeStartedVideoSearch(query: string, limit: number) {
  const started = prefetchedWebVideoSearches.get(query);
  prefetchedWebVideoSearches.delete(query);
  return started && started.expiresAt > Date.now() && started.limit >= limit
    ? started.promise
    : null;
}

export const youtubeWebVideoSearch = {
  async search(query: string, { limit = 5, timeoutMs = YOUTUBE_REQUEST_TIMEOUT_MS } = {}) {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const started = await takeStartedVideoSearch(trimmed, limit);
    return started?.slice(0, limit) ?? searchWebVideos(trimmed, limit, timeoutMs);
  },
};

const createSession = async () => {
  const { Innertube, YTNodes } = await import("youtubei.js");
  const youtube = await Innertube.create({
    lang: "en",
    retrieve_player: false,
    generate_session_locally: true,
    fetch: (input, init) =>
      fetch(input, { ...init, signal: AbortSignal.timeout(YOUTUBE_REQUEST_TIMEOUT_MS) }),
  });
  return {
    youtube,
    MusicCarouselShelf: YTNodes.MusicCarouselShelf,
    MusicShelf: YTNodes.MusicShelf,
    MusicTwoRowItem: YTNodes.MusicTwoRowItem,
    MusicResponsiveListItem: YTNodes.MusicResponsiveListItem,
  };
};

let session: ReturnType<typeof createSession> | null = null;

const getSession = () => {
  session ??= createSession().catch((error) => {
    session = null;
    throw error;
  });
  return session;
};

function embedUrl(videoId: string) {
  return `https://www.youtube-nocookie.com/embed/${videoId}`;
}

function readVideoRowChannel(
  authors: { name: string }[] | undefined,
  artists: { name: string }[] | undefined,
  details: string[],
) {
  return (
    authors?.[0]?.name ||
    artists?.[0]?.name ||
    details.slice(0, Math.max(details.indexOf(" • "), 0)).join("") ||
    ""
  );
}

export const youtubeVideoSearch = {
  async search(query: string): Promise<YoutubeVideoResult[]> {
    if (shouldOffloadMedia()) {
      return requestMediaWorker("youtubeVideoSearch", [query], { timeoutMs: 30_000 });
    }
    const { youtube } = await getSession();
    const results = await youtube.music.search(query, { type: "video" });
    return (results.videos?.contents ?? []).flatMap((row) => {
      if (row.item_type !== "video" || !row.id || !row.title) return [];
      const details = row.flex_columns[1]?.title.runs?.map((run) => run.text) ?? [];
      const channel = readVideoRowChannel(row.authors, row.artists, details);
      const live = details.some((text) => /\bwatching\b/iu.test(text));
      return [{ id: row.id, title: row.title, channel, live }];
    });
  },
};

function shelfItemToVideo(
  id: string | undefined,
  title: string | undefined,
  channel: string | undefined,
): YoutubeVideoResult[] {
  const trimmedTitle = title?.trim() || "";
  if (!id || !trimmedTitle) return [];
  return [{ id, title: trimmedTitle, channel: channel || "", live: false }];
}

export const youtubeArtistVideoSearch = {
  async fetch(artistName: string, channelId?: string | null): Promise<YoutubeVideoResult[]> {
    if (shouldOffloadMedia()) {
      return requestMediaWorker("youtubeArtistVideoSearch", [artistName, channelId ?? null], {
        timeoutMs: 30_000,
      });
    }
    const { youtube, MusicCarouselShelf, MusicShelf, MusicTwoRowItem, MusicResponsiveListItem } =
      await getSession();

    const extractShelfVideos = async (browseId: string): Promise<YoutubeVideoResult[]> => {
      const artist = await youtube.music.getArtist(browseId);
      const shelf = artist.sections.find((section) => {
        let heading: string | undefined;
        if (section.is(MusicCarouselShelf)) heading = section.header?.title.text;
        else if (section.is(MusicShelf)) heading = section.title.text;
        return heading?.trim().toLowerCase() === "videos";
      });
      if (!shelf) return [];
      return shelf.contents.flatMap((item) => {
        if (item.is(MusicTwoRowItem)) {
          return shelfItemToVideo(
            item.id,
            item.title.toString(),
            item.author?.name || item.artists?.[0]?.name,
          );
        }
        if (item.is(MusicResponsiveListItem)) {
          return shelfItemToVideo(
            item.id,
            item.title,
            item.authors?.[0]?.name || item.artists?.[0]?.name,
          );
        }
        return [];
      });
    };

    const trimmedChannelId = channelId?.trim() || "";
    if (CHANNEL_ID_PATTERN.test(trimmedChannelId)) {
      try {
        const fromChannel = await extractShelfVideos(trimmedChannelId);
        if (fromChannel.length > 0) return fromChannel;
      } catch {
        // Channel link may point to a non-artist channel; fall back to artist search.
      }
    }

    const searchResults = await youtube.music.search(artistName, { type: "artist" });
    const candidates = (searchResults.artists?.contents ?? [])
      .flatMap((row) => {
        if (row.item_type !== "artist" || !row.id || !row.id.startsWith("UC") || !row.name) {
          return [];
        }
        const similarity = bestArtistSimilarity([artistName], row.name) ?? 0;
        if (similarity < MATCH_POLICY.minArtistSimilarity) return [];
        return [{ id: row.id, similarity }];
      })
      .sort((a, b) => b.similarity - a.similarity);

    const bestArtist = candidates[0];
    if (!bestArtist) return [];
    return extractShelfVideos(bestArtist.id);
  },
};

export function takeStartedSongSearch(query: string) {
  const started = prefetchedSongSearches.get(query);
  prefetchedSongSearches.delete(query);
  return started && started.expiresAt > Date.now() ? started.promise : null;
}

// A song row reads "Artist, Artist & Artist • Album • 3:25". An artist without a
// channel is plain text, so the names come from the row instead of its links.
export const youtubeSongSearch = {
  async search(query: string): Promise<YoutubeSongResult[]> {
    const trimmed = query.trim();
    return (await takeStartedSongSearch(trimmed)) ?? searchSongs(trimmed);
  },
};

function isExcludedMusicVideo(result: YoutubeVideoResult) {
  if (!VIDEO_ID_PATTERN.test(result.id) || result.live) return true;
  if (TOPIC_CHANNEL.test(result.channel)) return true;
  if (NON_MUSIC_VIDEO_WORDS.test(result.title)) return true;
  return false;
}

function videoPreference(result: YoutubeVideoResult, artistChannel: string | null) {
  const officialMusicVideo = /\bofficial\s+(?:music\s+)?video\b/iu.test(result.title) ? 0 : 1;
  return officialMusicVideo * 2 + (artistChannel ? 0 : 1);
}

async function findVideo(artist: string, title: string) {
  const results = await youtubeVideoSearch.search(`${artist} ${title} official music video`);
  const request = { title, artists: [artist] };
  const matches = results
    .slice(0, 10)
    .flatMap((result) => {
      if (isExcludedMusicVideo(result)) return [];
      if (!MUSIC_VIDEO_WORDS.test(result.title)) return [];
      const parsed = parseYoutubeTitle(result.title, [artist], title);
      const upload = readYoutubeUpload(result.title, result.channel, [artist]);
      const comparison = compareRecording(request, {
        title: parsed.title,
        versionTitle: parsed.versionTitle,
        artists: [parsed.artist || upload.channelArtist].filter(Boolean),
      });
      if (
        comparison.contradictions.length ||
        comparison.titleSimilarity !== 1 ||
        comparison.artistSimilarity == null ||
        comparison.artistSimilarity < MATCH_POLICY.minArtistSimilarity
      )
        return [];
      return [{ result, preference: videoPreference(result, upload.channelArtist) }];
    })
    .sort((a, b) => a.preference - b.preference);
  const match = matches[0]?.result;
  return match
    ? {
        videoId: match.id,
        embedUrl: embedUrl(match.id),
      }
    : null;
}

function cleanShelfVideoTitle(rawTitle: string, artist: string) {
  const parsed = parseYoutubeTitle(rawTitle, [artist], rawTitle);
  const cleaned = parsed.title.trim();
  return cleaned || rawTitle.trim();
}

async function fetchArtistShelfVideos(
  artist: string,
  channelId?: string | null,
): Promise<CachedArtistVideo[]> {
  const results = await youtubeArtistVideoSearch.fetch(artist, channelId);
  const seenIds = new Set<string>();
  const seenTitles = new Set<string>();
  const videos: CachedArtistVideo[] = [];
  for (const result of results) {
    if (isExcludedMusicVideo(result)) continue;
    if (seenIds.has(result.id)) continue;
    const trackTitle = cleanShelfVideoTitle(result.title, artist);
    const normalizedTitle = normalizeMatchText(trackTitle);
    if (normalizedTitle && seenTitles.has(normalizedTitle)) continue;
    seenIds.add(result.id);
    if (normalizedTitle) seenTitles.add(normalizedTitle);
    videos.push({
      videoId: result.id,
      embedUrl: embedUrl(result.id),
      trackTitle,
      rawTitle: result.title,
    });
  }
  return videos;
}

async function getCachedArtistShelfVideos(
  artist: string,
  channelId?: string | null,
): Promise<CachedArtistVideo[]> {
  const normalizedChannel = channelId?.trim() || "";
  const key = `${artist.toLowerCase()}\0${normalizedChannel}`;
  const cached = youtubeArtistVideosCache.get(key);
  if (cached !== undefined) return cached;
  const existing = artistVideosInflight.get(key);
  if (existing) return existing;
  const lookup = fetchArtistShelfVideos(artist, normalizedChannel || undefined)
    .then((videos) => {
      youtubeArtistVideosCache.set(key, videos, videos.length ? 24 * 3600 : 300);
      return videos;
    })
    .finally(() => artistVideosInflight.delete(key));
  artistVideosInflight.set(key, lookup);
  return lookup;
}

function matchesTrack(artist: string, trackTitle: string, video: CachedArtistVideo) {
  const comparison = compareRecording(
    { title: trackTitle, artists: [artist] },
    { title: video.trackTitle, versionTitle: video.rawTitle, artists: [artist] },
  );
  return comparison.contradictions.length === 0 && comparison.titleSimilarity === 1;
}

async function prioritizeTrackVideo(
  artist: string,
  trackTitle: string,
  ordered: CachedArtistVideo[],
) {
  const matchIndex = ordered.findIndex((video) => matchesTrack(artist, trackTitle, video));
  if (matchIndex > 0) {
    const [matched] = ordered.splice(matchIndex, 1);
    if (matched) ordered.unshift(matched);
    return;
  }
  if (matchIndex === 0) return;
  try {
    const direct = await youtubeFindTopSongVideo(artist, trackTitle);
    if (direct && !ordered.some((video) => video.videoId === direct.videoId)) {
      ordered.unshift({ ...direct, trackTitle, rawTitle: trackTitle });
    }
  } catch {
    // Keep the artist's curated shelf if the per-track fallback fails.
  }
}

export async function youtubeFindArtistVideos(
  artistName: string | null | undefined,
  options?: {
    trackTitle?: string | null;
    channelId?: string | null;
    limit?: number;
  },
): Promise<ArtistMusicVideo[]> {
  const artist = String(artistName || "").trim();
  if (!artist) return [];
  const limit = Math.max(1, Math.min(options?.limit ?? 6, 10));
  const trackTitle = String(options?.trackTitle || "").trim();

  const shelf = await getCachedArtistShelfVideos(artist, options?.channelId);
  const ordered = [...shelf];
  if (trackTitle) await prioritizeTrackVideo(artist, trackTitle, ordered);

  return ordered.slice(0, limit).map(({ videoId, embedUrl: url, trackTitle: title }) => ({
    videoId,
    embedUrl: url,
    trackTitle: title,
  }));
}

export async function youtubeFindTopSongVideo(
  artistName: string | null | undefined,
  trackTitle: string | null | undefined,
) {
  const artist = String(artistName || "").trim();
  const title = String(trackTitle || "").trim();
  if (!artist || !title) return null;
  const key = `${artist.toLowerCase()}\0${title.toLowerCase()}`;
  const cached = youtubeVideoCache.get(key);
  if (cached !== undefined) return cached;
  const existing = inflight.get(key);
  if (existing) return existing;
  const lookup = findVideo(artist, title)
    .then((video) => {
      youtubeVideoCache.set(key, video, video ? 24 * 3600 : 300);
      return video;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, lookup);
  return lookup;
}
