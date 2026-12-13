import type {
  PlaylistGenre,
  PlaylistPool,
} from "../../backend/services/providers/metadataMappers.ts";

const id = (n: number) => `abc00000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export const poolIndex: { genres: PlaylistGenre[] } = {
  genres: ["Rock", "Jazz", "Bebop"].map((name) => ({
    key: name.toLowerCase(),
    name,
    artists: 80,
    editions: [
      { kind: "essentials", artistId: null, image: null },
      { kind: "deep-cuts", artistId: null, image: null },
      { kind: 1960, artistId: id(79), image: null },
      { kind: 1970, artistId: null, image: null },
    ],
    related: name === "Jazz" ? ["bebop"] : [],
  })),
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
