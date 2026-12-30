import { splitArtistTitleSegments } from "./candidateNormalizer.ts";
import {
  extractVariants,
  isPromoGroup,
  stripPromoDescriptors,
  type NameList,
} from "./semanticPolicy.ts";
import {
  bestArtistSimilarity,
  isSameAlbumTitle,
  MATCH_POLICY,
  normalizeMatchText,
  titleSimilarity,
} from "./nativeMatcher.ts";
import type { SearchTrackRequest } from "./trackIdentity.ts";
import { coreAlbumTitle } from "./titleText.ts";

const VIDEO_WORDS = /\b(?:video|mv|clip)\b/iu;
const LYRIC_VIDEO = /\blyrics?\s+video\b/giu;
const ARTIST_SEGMENT_SIMILARITY = 0.6;

// "Fleetwood Mac - Topic" and "DaftPunkVEVO" are the artist's own channels.
function channelArtistName(channel: string | null | undefined) {
  return String(channel || "")
    .replace(/\s*-\s*topic$/iu, "")
    .replace(/\s*vevo$/iu, "")
    .replace(/\s+official$/iu, "")
    .trim();
}

export function youtubeVideoCredit(title: string, channel: string) {
  const parts = splitArtistTitleSegments(title);
  if (parts?.length !== 2) return null;
  const [artistName, trackName] = parts;
  if (
    !artistName ||
    !trackName ||
    channelArtistName(channel) !== channel ||
    trackName.toLowerCase().includes(channel.toLowerCase()) ||
    extractVariants(title).cover
  )
    return null;
  return { artistName, trackName };
}

// An upload on the artist's channel that is not a music video is the release
// audio, like the "- Topic" uploads YouTube makes from label feeds. Lyric
// videos and visualizers carry the studio audio; music videos are often cut
// differently.
export function readYoutubeUpload(
  title: string | null | undefined,
  channel: string | null | undefined,
  artistNames: NameList,
) {
  const channelArtist = channelArtistName(channel);
  const artistChannel =
    (bestArtistSimilarity(artistNames, channelArtist) ?? 0) >= MATCH_POLICY.minArtistSimilarity;
  return {
    channelArtist: artistChannel ? channelArtist : null,
    officialAudio: artistChannel && !VIDEO_WORDS.test(String(title || "").replace(LYRIC_VIDEO, "")),
  };
}

function cleanYoutubeTitleSegment(segment: string, requestedTitle: string | null | undefined) {
  const trimmed = segment.trim();
  if (!trimmed) return "";
  const cleaned = stripPromoDescriptors(trimmed).trim();
  if (cleaned && !isPromoGroup(cleaned)) return cleaned;
  return titleSimilarity(requestedTitle, trimmed) === 1 ? trimmed : "";
}

// Video titles read "Artist - Title (Official Video)", "Title - Artist",
// "Artist「Title」", or only "Title" on the artist's channel, often followed
// by "| Album". The segment that names the artist is the artist; of the rest,
// the part closest to the requested title is the title, and all of it keeps
// any version wording.
export function parseYoutubeTitle(
  title: string | null | undefined,
  artistNames: NameList,
  requestedTitle: string | null | undefined,
) {
  const raw = String(title || "").trim();
  const expanded = raw
    .replaceAll("－", " - ")
    .replaceAll("｜", " | ")
    .replace(/[「『]([^」』]+)[」』]/gu, " - $1 - ");
  const segments = expanded
    .split(/\s+\|\s+/u)
    .flatMap((part) => splitArtistTitleSegments(part) || [part])
    .map((segment) => cleanYoutubeTitleSegment(segment, requestedTitle))
    .filter(Boolean);
  if (segments.length === 0) {
    const fallback = stripPromoDescriptors(expanded) || raw;
    return { title: fallback, versionTitle: fallback, artist: null };
  }
  const scores = segments.map((segment) =>
    segments.length > 1 ? (bestArtistSimilarity(artistNames, segment) ?? 0) : 0,
  );
  const best = Math.max(...scores);
  const artistIndex = best >= ARTIST_SEGMENT_SIMILARITY ? scores.indexOf(best) : -1;
  const rest = segments.filter((_, index) => index !== artistIndex);
  const versionTitle = rest.join(" - ");
  const titleOption = [versionTitle, ...(rest.length > 1 ? rest : [])].reduce((kept, option) =>
    titleSimilarity(requestedTitle, option) > titleSimilarity(requestedTitle, kept) ? option : kept,
  );
  // In "Other Artist - Title" the first part names whoever else recorded it.
  const claimedArtist =
    artistIndex < 0 &&
    segments.length === 2 &&
    titleOption === segments[1] &&
    titleSimilarity(requestedTitle, segments[1]) > titleSimilarity(requestedTitle, segments[0])
      ? segments[0]
      : null;
  return {
    title: titleOption,
    versionTitle,
    artist: artistIndex >= 0 ? segments[artistIndex] : claimedArtist,
  };
}

function pickYoutubeFileTitle(
  tagTitle: string | null | undefined,
  videoTitle: string | null | undefined,
  fromTags: ReturnType<typeof parseYoutubeTitle>,
  fromVideo: ReturnType<typeof parseYoutubeTitle> | null,
  requestedTitle: string | null | undefined,
) {
  if (!fromVideo) return fromTags.title;
  const tagFromVideoTitle =
    !videoTitle || normalizeMatchText(videoTitle).includes(normalizeMatchText(tagTitle));
  if (
    tagFromVideoTitle &&
    titleSimilarity(requestedTitle, fromVideo.title) >
      titleSimilarity(requestedTitle, fromTags.title)
  ) {
    return fromVideo.title;
  }
  return fromTags.title;
}

// yt-dlp returns YouTube's own track and artist when it has them; otherwise
// the video title and channel carry the evidence. YouTube's own track title
// outranks the uploader's wording, and in "Six Feet Under - Song - AC/DC" the
// credit names who performs the cover.
export function readYoutubeFile(
  {
    tagTitle,
    tagArtists = [],
    videoTitle,
    channel,
  }: {
    tagTitle: string | null | undefined;
    tagArtists?: string[];
    videoTitle?: string | null;
    channel?: string | null;
  },
  artistNames: NameList,
  requestedTitle: string | null | undefined,
) {
  const fromTags = parseYoutubeTitle(tagTitle, artistNames, requestedTitle);
  const fromVideo = videoTitle ? parseYoutubeTitle(videoTitle, artistNames, requestedTitle) : null;
  const upload = readYoutubeUpload(videoTitle || tagTitle, channel, artistNames);
  const uploader = normalizeMatchText(channelArtistName(channel));
  const credited = tagArtists
    .map(channelArtistName)
    .filter((name) => upload.channelArtist || !uploader || normalizeMatchText(name) !== uploader)
    .filter((name) => titleSimilarity(requestedTitle, name) < 1);
  const title = pickYoutubeFileTitle(tagTitle, videoTitle, fromTags, fromVideo, requestedTitle);
  const fallbackArtist = fromVideo?.artist || fromTags.artist || upload.channelArtist;
  return {
    title,
    versionTitle: [fromTags.versionTitle, fromVideo?.versionTitle].filter(Boolean).join(" "),
    artists: credited.length ? credited : [fallbackArtist].filter(Boolean),
    officialAudio: upload.officialAudio,
  };
}

// Whether a YouTube Music song's album is the requested one. A request that
// names no album has no other album to rule out.
export function isRequestedYoutubeAlbum(
  request: SearchTrackRequest,
  album: string | null | undefined,
) {
  return (
    !request.albumName || isSameAlbumTitle(coreAlbumTitle(request.albumName), coreAlbumTitle(album))
  );
}
