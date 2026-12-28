const base64 = (values: ArrayBufferView) =>
  Buffer.from(values.buffer, values.byteOffset, values.byteLength).toString("base64");

/** A published taste map. List artists from most to least listened. */
export function tasteMapFile(
  artists: { name: string; mbid: string; at: number[]; genres?: string[] }[],
) {
  const genres = [...new Set(artists.flatMap((artist) => artist.genres ?? []))];
  const ones = new Float32Array(artists.length).fill(1);
  return {
    version: 1,
    dims: artists[0]?.at.length ?? 1,
    ids: Buffer.from(artists.map(({ mbid }) => mbid.replaceAll("-", "")).join(""), "hex").toString(
      "base64",
    ),
    names: artists.map(({ name }) => name),
    images: artists.map(() => null),
    genres,
    tags: artists.map((artist) => (artist.genres ?? []).map((genre) => genres.indexOf(genre))),
    pull: base64(ones),
    rank: base64(ones),
    vectors: base64(Int8Array.from(artists.flatMap(({ at }) => at))),
  };
}
