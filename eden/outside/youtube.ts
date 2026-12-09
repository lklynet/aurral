import * as v from "valibot";
import type { Artist, Music, Outside, Song, Track } from "./music.ts";

const SEARCH_SUFFIX = /\s+official music video$/i;
const YTMUSIC_VIDEO_PARAMS = "EgWKAQIQAQ%3D%3D";
const YTMUSIC_ARTIST_PARAMS = "EgWKAQIgAQ%3D%3D";

// YouTube IDs are 11 URL-safe characters, and a track's number fits in that.
const videoId = (track: Track) => track.number.toString(36).padStart(11, "0");
const artistChannelId = (artist: Artist) => `UC${artist.number.toString(36).padStart(22, "0")}`;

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
  const length = formatLength(durationMs);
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

const musicVideoRow = (track: Track) => {
  const id = videoId(track);
  const length = formatLength(track.durationMs);
  const watchEndpoint = {
    videoId: id,
    watchEndpointMusicSupportedConfigs: {
      watchEndpointMusicConfig: { musicVideoType: "MUSIC_VIDEO_TYPE_OMV" },
    },
  };
  return {
    musicResponsiveListItemRenderer: {
      playlistItemData: { videoId: id },
      flexColumns: [
        songColumn({
          text: `${track.artist.name} - ${track.title} (Official Music Video)`,
          navigationEndpoint: { watchEndpoint },
        }),
        songColumn(
          browse(track.artist.name, artistChannelId(track.artist)),
          { text: " • " },
          { text: "1.2M views" },
          { text: " • " },
          { text: length },
        ),
      ],
    },
  };
};

const musicArtistRow = (artist: Artist) => ({
  musicResponsiveListItemRenderer: {
    navigationEndpoint: {
      browseEndpoint: {
        browseId: artistChannelId(artist),
        browseEndpointContextSupportedConfigs: {
          browseEndpointContextMusicConfig: { pageType: "MUSIC_PAGE_TYPE_ARTIST" },
        },
      },
    },
    flexColumns: [songColumn({ text: artist.name }), songColumn({ text: "Artist" })],
  },
});

const musicShelfSearchResults = (title: string, contents: unknown[]) => ({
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
                      title: text(title),
                      contents,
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

const songResults = (query: string, music: Music) =>
  musicShelfSearchResults("Songs", music.findSongs(query).slice(0, 20).map(song));

const musicVideoResults = (query: string, music: Music) =>
  musicShelfSearchResults(
    "Videos",
    music.findTracks(query.replace(SEARCH_SUFFIX, "")).slice(0, 5).map(musicVideoRow),
  );

const musicArtistResults = (query: string, music: Music) =>
  musicShelfSearchResults("Artists", music.findArtists(query).slice(0, 5).map(musicArtistRow));

const artistVideosBrowse = (browseId: string, music: Music) => {
  if (!browseId.startsWith("UC")) return undefined;
  const artistNumber = Number.parseInt(browseId.slice(2), 36);
  const artist = Number.isFinite(artistNumber) ? music.artistByNumber.get(artistNumber) : undefined;
  if (!artist) return undefined;
  const tracks = artist.albums.flatMap((album) => album.tracks).slice(0, 6);
  return {
    contents: {
      singleColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              selected: true,
              content: {
                sectionListRenderer: {
                  contents: [
                    {
                      musicCarouselShelfRenderer: {
                        header: {
                          musicCarouselShelfBasicHeaderRenderer: {
                            title: text("Videos"),
                          },
                        },
                        contents: tracks.map((track) => {
                          const id = videoId(track);
                          return {
                            musicTwoRowItemRenderer: {
                              thumbnailRenderer: {
                                musicThumbnailRenderer: {
                                  thumbnail: {
                                    thumbnails: [
                                      {
                                        url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
                                        width: 480,
                                        height: 360,
                                      },
                                    ],
                                  },
                                },
                              },
                              title: text(`${track.title} (Official Music Video)`),
                              subtitle: {
                                runs: [
                                  browse(artist.name, artistChannelId(artist)),
                                  { text: " • 1.2M views" },
                                ],
                              },
                              navigationEndpoint: {
                                watchEndpoint: {
                                  videoId: id,
                                  watchEndpointMusicSupportedConfigs: {
                                    watchEndpointMusicConfig: {
                                      musicVideoType: "MUSIC_VIDEO_TYPE_OMV",
                                    },
                                  },
                                },
                              },
                            },
                          };
                        }),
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
  };
};

const searchSchema = v.object({
  query: v.string(),
  params: v.optional(v.string()),
  context: v.object({ client: v.object({ clientName: v.string() }) }),
});

const browseSchema = v.object({
  browseId: v.string(),
  context: v.object({ client: v.object({ clientName: v.string() }) }),
});

// Aurral finds artist videos and songs to download through the search API that
// YouTube's and YouTube Music's own web players share.
export const youtube: Outside = {
  hosts: ["www.youtube.com"],
  respond({ url, body }, music) {
    if (url.pathname === "/youtubei/v1/config") return {};
    if (url.pathname === "/youtubei/v1/browse") {
      const asked = v.parse(browseSchema, JSON.parse(body));
      if (asked.context.client.clientName !== "WEB_REMIX") return undefined;
      return artistVideosBrowse(asked.browseId, music);
    }
    if (url.pathname !== "/youtubei/v1/search") return undefined;
    const asked = v.parse(searchSchema, JSON.parse(body));
    if (asked.context.client.clientName !== "WEB_REMIX") {
      return searchResults(asked.query, music);
    }
    if (asked.params === YTMUSIC_VIDEO_PARAMS) return musicVideoResults(asked.query, music);
    if (asked.params === YTMUSIC_ARTIST_PARAMS) return musicArtistResults(asked.query, music);
    return songResults(asked.query, music);
  },
};
