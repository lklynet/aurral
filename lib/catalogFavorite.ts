import * as v from "valibot";
import { UUID_REGEX } from "./uuid.ts";
import { BROWSE_PROVIDERS } from "./browsePlaylists.ts";

const name = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(500));
const mbid = v.pipe(v.string(), v.regex(UUID_REGEX), v.toLowerCase());
export const catalogFavorite = v.variant("kind", [
  v.object({ kind: v.literal("artist"), id: mbid, name }),
  v.object({
    kind: v.literal("album"),
    id: mbid,
    name,
    artistName: name,
    artistId: v.nullish(mbid),
  }),
  // The ID is the MusicBrainz recording ID, which also keys the song once the Library has it.
  v.object({
    kind: v.literal("song"),
    id: mbid,
    name,
    artistName: name,
    artistId: v.nullish(mbid),
    albumName: v.nullish(name),
    albumId: v.nullish(mbid),
    durationMs: v.nullish(v.pipe(v.number(), v.integer(), v.minValue(0))),
  }),
  v.object({
    kind: v.literal("playlist"),
    id: name,
    provider: v.picklist(BROWSE_PROVIDERS),
    name,
    curator: v.nullish(name),
    trackCount: v.nullish(v.pipe(v.number(), v.integer(), v.minValue(0))),
    artworkUrl: v.nullish(
      v.pipe(
        v.string(),
        v.maxLength(2048),
        v.transform((url) =>
          /^https:\/\/(?:[\w-]+\.)?dzcdn\.net\/images\//i.test(url) ? url : null,
        ),
      ),
    ),
  }),
]);
export type CatalogFavorite = v.InferOutput<typeof catalogFavorite>;
export { catalogIdentity } from "./catalogIdentity.ts";
