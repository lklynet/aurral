import { catalogIdentity } from "../../lib/catalogFavorite.ts";
import * as v from "valibot";
import { BROWSE_PROVIDERS } from "../../lib/browsePlaylists.ts";
import { UUID_REGEX } from "../../lib/uuid.ts";
import { db, dbHelpers } from "../config/db-sqlite.ts";
import type { SubsonicStarsRow } from "../db/rows.ts";
import { touchStars } from "./starChanges.ts";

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
  v.object({
    kind: v.literal("playlist"),
    id: name,
    provider: v.picklist(BROWSE_PROVIDERS),
    name,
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
type Item = v.InferOutput<typeof catalogFavorite>;

const save = db.prepare(`
 INSERT INTO subsonic_stars(user_id,entity_kind,entity_key,created_at,catalog_json)
 VALUES (?,?,?,?,?) ON CONFLICT(user_id,entity_kind,entity_key) DO UPDATE
 SET catalog_json=excluded.catalog_json WHERE catalog_json IS NULL
`);
const remove = db.prepare(
  "DELETE FROM subsonic_stars WHERE user_id=? AND entity_kind=? AND entity_key=?",
);
export const setCatalogFavorites = db.transaction(
  (userId: number, items: Item[], starred: boolean) => {
    let changes = 0;
    for (const item of items) {
      const key = catalogIdentity(item);
      changes += starred
        ? save.run(userId, item.kind, key, Date.now(), JSON.stringify(item)).changes
        : remove.run(userId, item.kind, key).changes;
    }
    if (changes) touchStars(userId);
  },
);

const list = db.prepare<
  [number],
  Pick<SubsonicStarsRow, "entity_key" | "entity_kind" | "catalog_json"> & { owned: number }
>(`
 SELECT s.entity_kind,s.entity_key,s.catalog_json, (ar.id IS NOT NULL OR al.id IS NOT NULL) AS owned
 FROM subsonic_stars s
 LEFT JOIN library_artists ar ON s.entity_kind='artist' AND ar.identity_key=s.entity_key
 LEFT JOIN library_albums al ON s.entity_kind='album' AND al.identity_key=s.entity_key
 WHERE s.user_id=? AND s.entity_kind IN ('artist','album','playlist')
 ORDER BY s.created_at DESC
`);
export function getCatalogFavorites(userId: number) {
  const keys: string[] = [];
  const favorites: Item[] = [];
  for (const row of list.all(userId)) {
    keys.push(row.entity_kind + ":" + row.entity_key);
    if (row.owned || !row.catalog_json) continue;
    const item = v.safeParse(catalogFavorite, dbHelpers.parseJSON(row.catalog_json));
    if (item.success) favorites.push(item.output);
  }
  return { keys, favorites };
}

const playlistKeys = db.prepare<[number], Pick<SubsonicStarsRow, "entity_key">>(
  "SELECT entity_key FROM subsonic_stars WHERE user_id=? AND entity_kind='playlist'",
);
export function favoritePlaylistIds(userId: number, provider: (typeof BROWSE_PROVIDERS)[number]) {
  const prefix = provider + ":";
  return new Set(
    playlistKeys
      .all(userId)
      .flatMap((row) =>
        row.entity_key.startsWith(prefix) ? [row.entity_key.slice(prefix.length)] : [],
      ),
  );
}
