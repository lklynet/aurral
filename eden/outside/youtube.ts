import * as v from "valibot";
import type { Music, Outside, Song, Track } from "./music.ts";

const SEARCH_SUFFIX = /\s+official music video$/i;

// YouTube IDs are 11 URL-safe characters, and a track's number fits in that.
const videoId = (track: Track) => track.number.toString(36).padStart(11, "0");

const text = (value: string) => ({ runs: [{ text: value }] });
const formatLength = (durationMs: number) => {
  const seconds = Math.round(durationMs / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

const video = (track: Track) => {
  const length = formatLength(track.durationMs);
  return {
    videoRenderer: {
      videoId: videoId(track),
      title: text(`${track.artist.name} - ${track.title} (Official Music Video)`),
      ownerText: text(track.artist.name),
      publishedTimeText: { simpleText: "3 years ago" },
      lengthText: { simpleText: length },
      thumbnailOverlays: [
        { thumbnailOverlayTimeStatusRenderer: { text: { simpleText: length }, style: "DEFAULT" } },
      ],
    },
  };
};

const searchResults = (query: string, music: Music) => ({
  estimatedResults: "1",
  contents: {
    twoColumnSearchResultsRenderer: {
      primaryContents: {
        sectionListRenderer: {
          contents: [
            {
              itemSectionRenderer: {
                contents: music.findTracks(query.replace(SEARCH_SUFFIX, "")).slice(0, 5).map(video),
              },
            },
          ],
        },
      },
    },
  },
});

const songColumn = (...runs: { text: string; navigationEndpoint?: unknown }[]) => ({
  musicResponsiveListItemFlexColumnRenderer: { text: { runs } },
});

const browse = (value: string, browseId: string) => ({
  text: value,
  navigationEndpoint: { browseEndpoint: { browseId } },
});

const song = ({ id, title, artist, album, durationMs }: Song) => {
  const seconds = Math.round(durationMs / 1000);
  const length = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  const watchEndpoint = {
    videoId: id,
    watchEndpointMusicSupportedConfigs: {
      watchEndpointMusicConfig: { musicVideoType: "MUSIC_VIDEO_TYPE_ATV" },
    },
  };
  return {
    musicResponsiveListItemRenderer: {
      playlistItemData: { videoId: id },
      flexColumns: [
        songColumn({ text: title, navigationEndpoint: { watchEndpoint } }),
        songColumn(
          browse(artist, "UCeden"),
          { text: " • " },
          browse(album, "MPREb_eden"),
          { text: " • " },
          { text: length },
        ),
      ],
    },
  };
};

const songResults = (query: string, music: Music) => ({
  contents: {
    tabbedSearchResultsRenderer: {
      tabs: [
        {
          tabRenderer: {
            selected: true,
            content: {
              sectionListRenderer: {
                contents: [
                  {
                    musicShelfRenderer: {
                      title: text("Songs"),
                      contents: music.findSongs(query).slice(0, 20).map(song),
                    },
                  },
                ],
              },
            },
          },
        },
      ],
    },
  },
});

const searchSchema = v.object({
  query: v.string(),
  context: v.object({ client: v.object({ clientName: v.string() }) }),
});

// Aurral finds artist videos and songs to download through the search API that
// YouTube's and YouTube Music's own web players share.
export const youtube: Outside = {
  hosts: ["www.youtube.com"],
  respond({ url, body }, music) {
    if (url.pathname === "/youtubei/v1/config") return {};
    if (url.pathname !== "/youtubei/v1/search") return undefined;
    const asked = v.parse(searchSchema, JSON.parse(body));
    return asked.context.client.clientName === "WEB_REMIX"
      ? songResults(asked.query, music)
      : searchResults(asked.query, music);
  },
};
