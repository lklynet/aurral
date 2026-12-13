import type {
  PlaylistGenre,
  PlaylistEdition,
  PlaylistPool,
} from "../../backend/services/providers/metadataMappers.ts";

const id = (n: number) => `abc00000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export const version = "0123456789abcdef0";
const genres = ["Rock", "Jazz", "Bebop"].map((name) => ({
  key: name.toLowerCase(),
  name,
  artists: 80,
  related: name === "Jazz" ? ["bebop"] : [],
})) satisfies PlaylistGenre[];

export const poolIndex = {
  genres,
  playlists: genres.flatMap(({ key, name }) => {
    const base = { version, genres: [key], image: null };
    return [
      { ...base, kind: "essentials", id: "essentials-" + key, name: name + " Essentials" },
      { ...base, kind: "deep-cuts", id: "deep-cuts-" + key, name: name + " Deep Cuts" },
      { ...base, kind: "decade", decade: 1960, id: "1960s-" + key, name: "60s " + name },
      { ...base, kind: "decade", decade: 1970, id: "1970s-" + key, name: "70s " + name },
    ] satisfies PlaylistEdition[];
  }),
};

export const jazzPool: PlaylistPool = {
  artists: Array.from({ length: 80 }, (_, n) => ({
    id: id(n),
    name: `Player ${n}`,
    genres: n === 0 ? ["Jazz", "Swing"] : ["Jazz"],
    tracks: Array.from({ length: 6 }, (_, rank) => ({
      recordingId: id(1000 + n * 10 + rank),
      title: `Song ${n}.${rank}`,
      albumId: id(10000 + n * 10 + rank),
      albumTitle: rank % 2 ? "Seventies" : "Sixties",
      durationMs: 200000,
      year: rank % 2 ? 1970 : 1969,
      cover: null,
    })),
  })),
};

export const sixties = {
  version,
  tracks: jazzPool.artists.slice(-30).map(({ id, name, genres, tracks }) => ({
    ...tracks[0]!,
    artistId: id,
    artistName: name,
    genres,
  })),
};
