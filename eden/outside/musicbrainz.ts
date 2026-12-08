import { pageOf, type Outside } from "./music.ts";

const NOT_FOUND = undefined;

function respondArtist(url: URL, id: string | undefined, music: Parameters<Outside["respond"]>[1]) {
  if (id) {
    const artist = music.artistById.get(id);
    return artist ? { id, name: artist.name, "sort-name": artist.name } : NOT_FOUND;
  }
  const query = url.searchParams.get("query") ?? "";
  const [, tag] = /tag:"((?:[^"\\]|\\.)*)"/.exec(query) ?? [];
  const found = tag ? music.inGenre(tag.replace(/\\(.)/g, "$1")) : music.findArtists(query);
  return {
    count: found.length,
    offset: Number(url.searchParams.get("offset")) || 0,
    artists: pageOf(found, url, "limit", "offset").map((artist) => ({
      id: artist.id,
      name: artist.name,
      "sort-name": artist.name,
      score: 100,
      tags: artist.genres.map((name) => ({ name, count: 1 })),
    })),
  };
}

function respondRelease(id: string | undefined, music: Parameters<Outside["respond"]>[1]) {
  if (!id) return { "release-count": 0, "release-offset": 0, releases: [] };
  const tracks = music.releaseCredits.get(id);
  if (!tracks) return NOT_FOUND;
  return {
    id,
    media: [
      {
        tracks: tracks.map(({ recording, id: artistId, name }) => ({
          "artist-credit": [{ name, joinphrase: "", artist: { id: artistId, name } }],
          recording: { id: recording },
        })),
      },
    ],
  };
}

export const musicbrainz: Outside = {
  hosts: ["musicbrainz.org"],
  respond({ url }, music) {
    const [, entity, id] = /^\/ws\/2\/([\w-]+)(?:\/([\w-]+))?\/?$/.exec(url.pathname) ?? [];
    if (entity === "genre" && id === "all") {
      const genres = music.genres.map((name) => ({ id: name, name }));
      return { "genre-count": genres.length, "genre-offset": 0, genres };
    }
    if (entity === "artist") return respondArtist(url, id, music);
    if (entity === "release") return respondRelease(id, music);
    if (entity === "release-group" && !id) {
      return { "release-group-count": 0, "release-group-offset": 0, "release-groups": [] };
    }
    return NOT_FOUND;
  },
};
