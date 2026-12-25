import * as v from "valibot";
import { MAX_SHARE_TRACKS } from "./shareManifest.ts";

const genre = v.pipe(v.string(), v.trim(), v.nonEmpty(), v.maxLength(64));
const decade = v.pipe(
  v.number(),
  v.integer(),
  v.multipleOf(10),
  v.minValue(1900),
  v.maxValue(2100),
);

export const playlistStyleSchema = v.object({
  genres: v.pipe(v.array(genre), v.maxLength(5)),
  decades: v.pipe(v.array(decade), v.maxLength(3)),
  eras: v.pipe(v.array(v.object({ genre, decade })), v.maxLength(3)),
});

export const playlistCreditsSchema = v.pipe(
  v.array(v.pipe(v.number(), v.integer())),
  v.maxLength(MAX_SHARE_TRACKS * 2),
);

export function creditKey(name: string) {
  let hash = 2166136261;
  const value = name.trim().toLowerCase();
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  return hash;
}

export const shelfSchema = v.object({
  playlists: v.array(
    v.object({
      id: v.string(),
      title: v.string(),
      handle: v.string(),
      trackCount: v.number(),
      publishedAt: v.number(),
      artist: v.nullish(v.string(), null),
      artists: v.optional(v.array(v.string())),
      artistKeys: v.optional(playlistCreditsSchema),
      artistCount: v.optional(v.number()),
      style: v.optional(playlistStyleSchema),
    }),
  ),
});
export const playlistSchema = v.object({
  id: v.string(),
  handle: v.string(),
  manifest: v.unknown(),
});
