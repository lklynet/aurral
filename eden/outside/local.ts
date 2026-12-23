import { releaseDate, type Outside } from "./music.ts";

// Lyrics, and everything "near me" needs: where the listener is and who plays there.

export const HOME = {
  city: "Portland",
  state: "Oregon",
  stateCode: "OR",
  countryCode: "US",
  postal: "97201",
  latitude: 45.5152,
  longitude: -122.6784,
};
const SAN_FRANCISCO = {
  city: "San Francisco",
  state: "California",
  stateCode: "CA",
  postal: "94103",
  latitude: 37.77,
  longitude: -122.41,
};
const LYRIC_LINE_SECONDS = 12;
const stamp = (seconds: number) =>
  `[${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}.00]`;

export const lrclib: Outside = {
  hosts: ["lrclib.net"],
  respond({ url }, music) {
    if (url.pathname !== "/api/get") return undefined;
    const title = url.searchParams.get("track_name");
    const track = music.findTracks(`${url.searchParams.get("artist_name")} ${title}`)[0];
    if (!track) return undefined;
    const lines = Array.from(
      { length: Math.max(1, Math.floor(track.durationMs / 1000 / LYRIC_LINE_SECONDS)) },
      (_, index) => ({ at: index * LYRIC_LINE_SECONDS, text: `${track.title}, line ${index + 1}` }),
    );
    return {
      id: track.number,
      trackName: track.title,
      artistName: track.artist.name,
      albumName: track.album.title,
      duration: Math.round(track.durationMs / 1000),
      instrumental: false,
      plainLyrics: lines.map((line) => line.text).join("\n"),
      syncedLyrics: lines.map((line) => `${stamp(line.at)} ${line.text}`).join("\n"),
    };
  },
};

export const places: Outside = {
  hosts: ["api.zippopotam.us", "ipapi.co", "ipwho.is", "nominatim.openstreetmap.org"],
  respond({ url }) {
    if (url.hostname === "api.zippopotam.us") {
      const place = url.pathname === `/us/${SAN_FRANCISCO.postal}` ? SAN_FRANCISCO : HOME;
      return {
        "post code": place.postal,
        country: "United States",
        places: [
          {
            "place name": place.city,
            state: place.state,
            "state abbreviation": place.stateCode,
            latitude: String(place.latitude),
            longitude: String(place.longitude),
          },
        ],
      };
    }
    if (url.hostname === "ipapi.co" || url.hostname === "ipwho.is") {
      return {
        success: true,
        postal: HOME.postal,
        city: HOME.city,
        region: HOME.state,
        region_code: HOME.stateCode,
        country_code: HOME.countryCode,
        latitude: HOME.latitude,
        longitude: HOME.longitude,
      };
    }
    return [
      {
        lat: String(HOME.latitude),
        lon: String(HOME.longitude),
        address: { city: HOME.city, state: HOME.state, country_code: "us" },
      },
    ];
  },
};

export const appleCharts: Outside = {
  hosts: ["rss.marketingtools.apple.com"],
  respond({ url }, music) {
    if (url.pathname.endsWith("/songs.json")) {
      const results = music.hits.slice(0, 100).map((track) => ({
        id: String(track.number),
        name: track.title,
        artistName: track.artist.name,
        artistId: String(track.artist.number),
        artworkUrl100: track.album.cover ?? "",
        releaseDate: releaseDate(track.album),
        genres: track.artist.genres.slice(0, 2).map((name) => ({ name })),
      }));
      return { feed: { title: "Top Songs", country: "us", results } };
    }
    if (!url.pathname.endsWith("/albums.json")) return undefined;
    const results = music.popular.flatMap((artist) =>
      artist.albums.slice(0, 1).map((album) => ({
        id: String(album.number),
        name: album.title,
        artistName: artist.name,
        artistId: String(artist.number),
        artworkUrl100: album.cover ?? "",
        releaseDate: releaseDate(album),
        genres: artist.genres.slice(0, 2).map((name) => ({ name })),
      })),
    );
    return { feed: { title: "Top Albums", country: "us", results: results.slice(0, 100) } };
  },
};
