import * as v from "valibot";
import { PLAYLIST_COVER_LAYOUTS, isPlaylistCoverColor } from "../playlistCoverTemplates.ts";

export const browseCoverSchema = v.object({
  title: v.string(),
  layout: v.picklist(PLAYLIST_COVER_LAYOUTS),
  color: v.pipe(
    v.number(),
    v.check((color) => isPlaylistCoverColor(color)),
  ),
  artist: v.nullable(v.object({ artistName: v.string(), artistMbid: v.nullish(v.string()) })),
  image: v.nullish(v.string()),
});
export type BrowseCover = v.InferOutput<typeof browseCoverSchema>;
