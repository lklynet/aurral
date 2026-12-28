const base64 = (values: ArrayBufferView) =>
  Buffer.from(values.buffer, values.byteOffset, values.byteLength).toString("base64");

const packIds = (ids: string[]) =>
  Buffer.from(ids.map((id) => id.replaceAll("-", "")).join(""), "hex").toString("base64");

type MappedArtist = {
  name: string;
  mbid: string;
  at: number[];
  genres?: string[];
  songs?: { id: string; at: number[] }[];
};

function songFile(artists: MappedArtist[]) {
  const songs = artists.flatMap(({ songs = [] }, artist) =>
    songs.map((song) => ({ ...song, artist })),
  );
  const ones = new Float32Array(songs.length).fill(1);
  return {
    dims: songs[0]?.at.length ?? 1,
    ids: packIds(songs.map(({ id }) => id)),
    artists: base64(Int32Array.from(songs.map(({ artist }) => artist))),
    pull: base64(ones),
    rank: base64(ones),
    vectors: base64(Int8Array.from(songs.flatMap(({ at }) => at))),
  };
}

/** A published taste map. List artists from most to least listened. */
export function tasteMapFile(artists: MappedArtist[]) {
  const genres = [...new Set(artists.flatMap((artist) => artist.genres ?? []))];
  const ones = new Float32Array(artists.length).fill(1);
  return {
    version: 1,
    dims: artists[0]?.at.length ?? 1,
    ids: packIds(artists.map(({ mbid }) => mbid)),
    names: artists.map(({ name }) => name),
    images: artists.map(() => null),
    genres,
    tags: artists.map((artist) => (artist.genres ?? []).map((genre) => genres.indexOf(genre))),
    pull: base64(ones),
    rank: base64(ones),
    vectors: base64(Int8Array.from(artists.flatMap(({ at }) => at))),
    ...(artists.some(({ songs }) => songs) && { songs: songFile(artists) }),
  };
}
