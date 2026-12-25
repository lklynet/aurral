import * as v from "valibot";
import { catalogFavorite } from "./catalogFavorite.ts";
import { UUID_REGEX } from "./uuid.ts";

const name = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(500));
const id = v.pipe(v.string(), v.regex(UUID_REGEX));
const number = v.nullish(v.pipe(v.number(), v.safeInteger(), v.minValue(0)));
const image = v.nullish(v.pipe(v.string(), v.maxLength(2048), v.regex(/^https:\/\//i)));

export const guestTrack = v.object({
  id,
  artistName: name,
  trackName: name,
  albumName: v.nullish(name),
  artistMbid: v.nullish(id),
  albumMbid: v.nullish(id),
  trackMbid: v.nullish(id),
  releaseMbid: v.nullish(id),
  durationMs: number,
  trackNumber: number,
  discNumber: number,
  addedAt: v.number(),
  artworkUrl: image,
});
export const guestPlaylist = v.object({
  id,
  name,
  description: v.nullish(v.pipe(v.string(), v.maxLength(4000))),
  createdAt: v.number(),
  updatedAt: v.number(),
  tracks: v.array(guestTrack),
});
export const guestCollection = v.object({
  favorites: v.array(v.object({ item: catalogFavorite, starredAt: v.number(), image })),
  playlists: v.array(guestPlaylist),
});
export type GuestTrack = v.InferOutput<typeof guestTrack>;
export type GuestPlaylist = v.InferOutput<typeof guestPlaylist>;

const importTrack = v.omit(guestTrack, ["id", "addedAt", "artworkUrl"]);
const importPlaylist = v.object({
  id,
  name,
  description: guestPlaylist.entries.description,
  tracks: v.pipe(v.array(importTrack), v.maxLength(10000)),
});
export const guestImport = v.object({
  favorites: v.pipe(v.array(catalogFavorite), v.maxLength(5000)),
  playlists: v.pipe(v.array(importPlaylist), v.maxLength(200)),
});
export type GuestImport = v.InferOutput<typeof guestImport>;
