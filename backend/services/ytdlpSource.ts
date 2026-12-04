import * as v from "valibot";
import { asAppError } from "../../lib/errors.ts";
import { trackSearchArtist } from "./downloadJobs/trackSearchQueries.ts";
import { youtubeSongSearch } from "./apiClients/youtube.ts";
import { writeAudioCover } from "./audioTags.ts";
import {
  DownloadSourceError,
  SourceBusyError,
  type DownloadSource,
  type ResolvedTrack,
} from "./download/downloadSource.ts";
import { getDownloadClient } from "./download/downloadClientSettings.ts";
import { buildYtdlpSearchQueries } from "./downloadJobs/ytdlpSearch.ts";
import type { buildResolvedJobTrack } from "./downloadUtils.ts";
import { logger } from "./logger.ts";
import { mergeSearchResults } from "./pipelineHelpers.ts";
import { buildSourceCandidates, prefilterCandidates } from "./trackMatching/index.ts";
import { isRequestedYoutubeAlbum, readYoutubeUpload } from "./trackMatching/youtubeEvidence.ts";
import { assertYoutubeReady, songUrl, type YtdlpClient } from "./ytdlpClient.ts";

const ytdlpClient = getDownloadClient("ytdlp");
const VIDEO_RESULTS = 5;
const MANUAL_RESULTS = 10;
const LIVE_STATUSES = new Set(["is_live", "was_live", "post_live", "is_upcoming"]);
const video = v.object({
  url: v.pipe(v.string(), v.minLength(1)),
  cover: v.nullish(v.string()),
});

type YtdlpVideo = Awaited<ReturnType<YtdlpClient["search"]>>[number];
type YtdlpSong = Awaited<ReturnType<typeof searchSongs>>[number];
type YtdlpResult = YtdlpVideo | YtdlpSong;

export function isYtdlpLiveResult(result: Pick<YtdlpVideo, "liveStatus">) {
  return LIVE_STATUSES.has(
    String(result?.liveStatus || "")
      .trim()
      .toLowerCase(),
  );
}

// A cover inside the file outranks every other cover of its album, so a song
// keeps its own only when it is from the requested album and Aurral has no
// release group to find that album's cover by.
const searchSongs = async (query: string, track: ResolvedTrack) =>
  (await youtubeSongSearch.search(query)).map((song) => ({
    ...song,
    url: songUrl(song.id),
    channel: song.artists[0] ?? "",
    cover: !track.albumMbid && isRequestedYoutubeAlbum(track, song.album) ? song.cover : null,
    song: true,
  }));

async function embedCover(file: string, url: string) {
  try {
    const { fetchRemoteImage } = await import("./imageProxyService.ts");
    const { buffer, contentType } = await fetchRemoteImage(url);
    await writeAudioCover(file, buffer, contentType);
  } catch (error) {
    logger.info("ytdlp", "Could not add the cover of a YouTube Music song", {
      url,
      error: asAppError(error)?.message || String(error),
    });
  }
}

// The release audio on the artist's channel is the copy to download, so the
// next query runs until a usable one turns up.
export function hasEnoughCandidates(
  aggregated: YtdlpVideo[],
  resolvedTrack: ReturnType<typeof buildResolvedJobTrack>,
) {
  const artistNames = [resolvedTrack.artistName, ...(resolvedTrack.artistAliases || [])].filter(
    Boolean,
  );
  return prefilterCandidates({
    source: "ytdlp",
    candidates: aggregated.filter((result) => !isYtdlpLiveResult(result)),
    request: resolvedTrack,
  }).some(
    (entry) =>
      !entry.rejected &&
      readYoutubeUpload(entry.candidate.title, entry.candidate.provider?.uploader, artistNames)
        .officialAudio,
  );
}

const resultKey = (entry: YtdlpResult) =>
  String(entry.id || entry.url || "")
    .trim()
    .toLowerCase();

// Live streams are not recordings of the requested track. A result keeps
// the channel, song, and live fields the matcher reads.
const toResults = (results: YtdlpResult[]) =>
  results
    .filter((result) => !("liveStatus" in result && isYtdlpLiveResult(result)))
    .map((result) => ({
      ...result,
      artist: result.channel || result.title,
      durationMs: result.durationSec ? result.durationSec * 1000 : null,
    }));

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
]);

// A link the user pasted names the video they want, so it skips the search
// and its matching.
export async function lookupYoutubeLink(link: string) {
  const url = URL.canParse(link) ? new URL(link) : null;
  if (!url || url.protocol !== "https:" || !YOUTUBE_HOSTS.has(url.hostname)) {
    throw new DownloadSourceError("Paste a YouTube link, like https://youtu.be/…");
  }
  const found = toResults(await ytdlpClient.lookup(url.href));
  if (!found.length) throw new DownloadSourceError("yt-dlp found no video at that link");
  return found.slice(0, 1);
}

async function searchTrack(track: ResolvedTrack, denied: ReadonlySet<string>) {
  assertYoutubeReady();
  const { queries, fallbackQuery } = buildYtdlpSearchQueries(track);
  let lastError = "";
  const searchOnce = async <Result extends YtdlpResult>(
    query: string,
    search: (query: string) => Promise<Result[]>,
  ) => {
    try {
      return (await search(query)).filter((result) => !denied.has(result.id));
    } catch (error) {
      if (error instanceof SourceBusyError) throw error;
      lastError = asAppError(error)?.message || String(error);
      logger.warn("ytdlp", "yt-dlp search failed", { query, error: lastError });
      return [];
    }
  };

  // YouTube Music lists the release audio with its artists, album, and length,
  // so one request judges every copy. Videos are searched only when none of
  // its songs could be the track.
  const songs = queries[0]
    ? await searchOnce(queries[0], (query) => searchSongs(query, track))
    : [];
  const { evaluations } = await buildSourceCandidates({
    source: "ytdlp",
    results: songs,
    request: track,
  });
  const videos: YtdlpVideo[] = [];
  if (!evaluations.some(({ decision }) => decision === "accept" || decision === "verify")) {
    const seen = new Set<string>();
    for (const query of [...queries, fallbackQuery].filter((value): value is string =>
      Boolean(value),
    )) {
      if (hasEnoughCandidates(videos, track)) break;
      if (query === fallbackQuery && videos.length > 0) break;
      const found = await searchOnce(query, (text) =>
        ytdlpClient.search(text, { limit: VIDEO_RESULTS }),
      );
      mergeSearchResults(videos, seen, found, resultKey);
    }
  }
  // A song id is also a video id. A video replaces the song with its id, so a
  // song judged off the requested album can still win as the artist's own
  // upload.
  const videoKeys = new Set(videos.map(resultKey));
  const results = [...songs.filter((song) => !videoKeys.has(resultKey(song))), ...videos];
  if (lastError && results.length === 0) throw new DownloadSourceError(lastError);
  return toResults(results);
}

export const ytdlpSource = {
  id: "ytdlp",
  get staging() {
    return ytdlpClient.stagingRoot();
  },
  tracks: {
    search: (track, { denied }) => searchTrack(track, denied),
    async manualSearch(track) {
      const query = [trackSearchArtist(track), track.trackName, track.albumName]
        .filter(Boolean)
        .join(" ");
      return toResults(await ytdlpClient.search(query, { limit: MANUAL_RESULTS }));
    },
    async download({ result, directory, signal }) {
      if (!v.is(video, result)) throw new DownloadSourceError("No yt-dlp video URL available");
      try {
        const file = await ytdlpClient.downloadAudio(result.url, { directory, signal });
        if (result.cover) await embedCover(file, result.cover);
        return { path: file };
      } catch (error) {
        if (error instanceof DownloadSourceError || error instanceof SourceBusyError) throw error;
        throw new DownloadSourceError(asAppError(error)?.message || String(error));
      }
    },
  },
} satisfies DownloadSource;
