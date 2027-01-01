import type { BrowseProvider } from "../../lib/browsePlaylists.ts";
import {
  catalogFavorite,
  catalogIdentity,
  type CatalogFavorite,
} from "../../lib/catalogFavorite.ts";
import * as v from "valibot";
export { catalogFavorite, type CatalogFavorite } from "../../lib/catalogFavorite.ts";
import { db, dbHelpers } from "../config/db-sqlite.ts";
import type { SubsonicStarsRow } from "../db/rows.ts";
import { touchStars } from "./starChanges.ts";

const save = db.prepare(`
 INSERT INTO subsonic_stars(user_id,entity_kind,entity_key,created_at,catalog_json)
 VALUES (?,?,?,?,?) ON CONFLICT(user_id,entity_kind,entity_key) DO UPDATE
 SET catalog_json=excluded.catalog_json WHERE catalog_json IS NULL
`);
const remove = db.prepare<[number, string, string], Pick<SubsonicStarsRow, "created_at">>(
  "DELETE FROM subsonic_stars WHERE user_id=? AND entity_kind=? AND entity_key=? RETURNING created_at",
);
export const removeCatalogFavorite = db.transaction((userId: number, item: CatalogFavorite) => {
  const removed = remove.get(userId, item.kind, catalogIdentity(item));
  if (removed) touchStars(userId);
  return removed?.created_at;
});
export const saveCatalogFavorites = db.transaction(
  (userId: number, items: CatalogFavorite[], starredAt = Date.now()) => {
    let changes = 0;
    for (const item of items)
      changes += save.run(
        userId,
        item.kind,
        catalogIdentity(item),
        starredAt,
        JSON.stringify(item),
      ).changes;
    if (changes) touchStars(userId);
  },
);

function readFavorite(json: string | null) {
  const result = v.safeParse(catalogFavorite, dbHelpers.parseJSON(json));
  if (!result.success) return null;
  const item = result.output;
  if (
    item.kind === "playlist" &&
    item.provider === "deezer" &&
    !item.artworkUrl &&
    /^\d+$/.test(item.id)
  ) {
    item.artworkUrl = `https://api.deezer.com/playlist/${item.id}/image?size=big`;
  }
  return item;
}

const snapshots = db.prepare<
  [number],
  Pick<SubsonicStarsRow, "entity_key" | "entity_kind" | "catalog_json" | "created_at">
>(
  "SELECT entity_kind,entity_key,catalog_json,created_at FROM subsonic_stars WHERE user_id=? AND catalog_json IS NOT NULL ORDER BY created_at DESC,entity_kind,entity_key",
);
export function savedCatalogItems(userId: number, playable: Set<string>) {
  const items: { item: CatalogFavorite; time: number }[] = [];
  for (const row of snapshots.iterate(userId)) {
    if (playable.has(row.entity_kind + ":" + row.entity_key)) continue;
    const item = readFavorite(row.catalog_json);
    if (item) items.push({ item, time: row.created_at });
  }
  return items;
}

const list = db.prepare<
  [number],
  Pick<SubsonicStarsRow, "entity_key" | "entity_kind" | "catalog_json"> & { owned: number }
>(`
 SELECT s.entity_kind,s.entity_key,s.catalog_json, (ar.id IS NOT NULL OR al.id IS NOT NULL) AS owned
 FROM subsonic_stars s
 LEFT JOIN library_artists ar ON s.entity_kind='artist' AND ar.identity_key=s.entity_key
 LEFT JOIN library_albums al ON s.entity_kind='album' AND al.identity_key=s.entity_key
 WHERE s.user_id=? AND (
   s.entity_kind IN ('artist','album','playlist')
   OR (s.entity_kind='song' AND s.catalog_json IS NOT NULL)
 )
 ORDER BY s.created_at DESC
`);
export function getCatalogFavorites(userId: number) {
  const keys: string[] = [];
  const favorites: CatalogFavorite[] = [];
  for (const row of list.all(userId)) {
    keys.push(row.entity_kind + ":" + row.entity_key);
    if (row.owned || !row.catalog_json || row.entity_kind === "song") continue;
    const item = readFavorite(row.catalog_json);
    if (item) favorites.push(item);
  }
  return { keys, favorites };
}

const playlistKeys = db.prepare<[number], Pick<SubsonicStarsRow, "entity_key">>(
  "SELECT entity_key FROM subsonic_stars WHERE user_id=? AND entity_kind='playlist'",
);
export function favoritePlaylistIds(userId: number, provider: BrowseProvider) {
  const prefix = provider + ":";
  return new Set(
    playlistKeys
      .all(userId)
      .flatMap((row) =>
        row.entity_key.startsWith(prefix) ? [row.entity_key.slice(prefix.length)] : [],
      ),
  );
}
