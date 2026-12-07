import createCache from "./simpleCache.ts";
import { compareRecording, MATCH_POLICY } from "../trackMatching/nativeMatcher.ts";
import { parseYoutubeTitle, readYoutubeUpload } from "../trackMatching/youtubeEvidence.ts";
import { requestMediaWorker, shouldOffloadMedia } from "../mediaWorkerClient.ts";

export const youtubeVideoCache = createCache<Awaited<ReturnType<typeof findVideo>>>(24 * 3600);
const inflight = new Map<string, ReturnType<typeof findVideo>>();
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
  return { youtube, Video: YTNodes.Video };
};

let session: ReturnType<typeof createSession> | null = null;

const getSession = () => {
  session ??= createSession().catch((error) => {
    session = null;
    throw error;
  });
  return session;
};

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

export const youtubeVideoSearch = {
  async search(query: string): Promise<YoutubeVideoResult[]> {
    if (shouldOffloadMedia()) {
      return requestMediaWorker("youtubeVideoSearch", [query], { timeoutMs: 30_000 });
    }
    const { youtube, Video } = await getSession();
    const results = await youtube.search(query, { type: "video" });
    return results.videos.flatMap((node) =>
      node.is(Video)
        ? [
            {
              id: node.video_id,
              title: node.title.toString(),
              channel: node.author.name || "",
              live: Boolean(
                node.is_live ||
                node.is_upcoming ||
                /^streamed\b/iu.test(node.published?.toString() || ""),
              ),
            },
          ]
        : [],
    );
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

type YoutubeSearchResult = Awaited<ReturnType<typeof youtubeVideoSearch.search>>[number];

function videoTypeRank(title: string) {
  if (/\blyrics?\b/iu.test(title)) return 1;
  if (/\bvisuali[sz]er\b/iu.test(title)) return 2;
  return /\b(?:video|mv|clip)\b/iu.test(title) ? 0 : 3;
}

function videoPreference(result: YoutubeSearchResult, artistChannel: string | null) {
  return (artistChannel ? 0 : 4) + videoTypeRank(result.title);
}

async function findVideo(artist: string, title: string) {
  const results = await youtubeVideoSearch.search(`${artist} ${title} official music video`);
  const request = { title, artists: [artist] };
  const matches = results
    .slice(0, 10)
    .flatMap((result) => {
      if (!/^[a-zA-Z0-9_-]{11}$/u.test(result.id) || result.live) return [];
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
        embedUrl: `https://www.youtube-nocookie.com/embed/${match.id}`,
      }
    : null;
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
