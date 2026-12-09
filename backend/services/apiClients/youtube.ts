import createCache from "./simpleCache.ts";
import {
  bestArtistSimilarity,
  compareRecording,
  MATCH_POLICY,
  normalizeMatchText,
} from "../trackMatching/nativeMatcher.ts";
import { parseYoutubeTitle, readYoutubeUpload } from "../trackMatching/youtubeEvidence.ts";
import { requestMediaWorker, shouldOffloadMedia } from "../mediaWorkerClient.ts";

const VIDEO_ID_PATTERN = /^[a-zA-Z0-9_-]{11}$/u;
const CHANNEL_ID_PATTERN = /^UC[a-zA-Z0-9_-]{22}$/u;
const TOPIC_CHANNEL = /\s*-\s*topic$/iu;
const MUSIC_VIDEO_WORDS = /\b(?:video|mv|clip)\b/iu;
const NON_MUSIC_VIDEO_WORDS =
  /\b(?:lyrics?|visuali[sz]er|official\s+audio|audio\s+only|behind\s+the\s+scenes|making\s+of|teaser|trailer|interview|reaction|tutorial|lesson|playthrough|karaoke|instrumental|sped\s+up|slowed|reverb|nightcore|8d\s+audio|live\s+(?:at|from|in|on|session|performance))\b/iu;

export type YoutubeVideoResult = {
  id: string;
  title: string;
  channel: string;
  live: boolean;
};

export type YoutubeSongResult = {
  id: string;
  title: string;
  artists: string[];
  album: string | null;
  durationSec: number | null;
  cover: string | null;
};

export type ArtistMusicVideo = {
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

// A song row reads "Artist, Artist & Artist • Album • 3:25". An artist without a
// channel is plain text, so the names come from the row instead of its links.
export const youtubeSongSearch = {
  async search(query: string): Promise<YoutubeSongResult[]> {
    if (shouldOffloadMedia()) {
      return requestMediaWorker("youtubeSongSearch", [query], { timeoutMs: 30_000 });
    }
    const { youtube } = await getSession();
    const results = await youtube.music.search(query, { type: "song" });
    return (results.songs?.contents ?? []).flatMap((row) => {
      if (row.item_type !== "song" || !row.id || !row.title) return [];
      const details = row.flex_columns[1]?.title.runs?.map((run) => run.text) ?? [];
      const [cover] = row.thumbnails;
      return [
        {
          id: row.id,
          title: row.title,
          artists: details
            .slice(0, Math.max(details.indexOf(" • "), 0))
            .filter((name) => name !== ", " && name !== " & "),
          album: row.album?.name ?? null,
          durationSec: row.duration?.seconds ?? null,
          cover: cover ? cover.url.replace(/=w\d+-h\d+/u, "=w1200-h1200") : null,
        },
      ];
    });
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
