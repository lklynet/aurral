import type { FAVORITE_FILTERS } from "../../lib/favoriteFilter.ts";
import { db } from "../config/db-sqlite.ts";
import { ensureLibraryRollups } from "../config/library-rollups.ts";
import type { RequestUser } from "../middleware/requestUser.ts";
import { savedCatalogItems, type CatalogFavorite } from "./catalogFavorites.ts";
import { getPlayableFavorites, hydrateFavoriteItems } from "./libraryQuery/libraryPage.ts";
import { pageNumber, pageSize } from "./libraryQuery/pageSql.ts";
import { toPublicLibrary } from "./publicLibrary.ts";
import { getLibraryStars } from "./subsonicLibraryService.ts";

const kinds = ["artists", "albums", "tracks"] as const;
type Kind = (typeof kinds)[number];
const entities = { artists: "artist", albums: "album", tracks: "song" } as const;
type Entry = { kind: Kind; id: number } | { kind: "catalog"; item: CatalogFavorite };
type Options = {
  type: (typeof FAVORITE_FILTERS)[number];
  direction: "asc" | "desc";
  songs?: "1";
  page?: string;
  pageSize?: string;
};

function catalogRows(userId: number, { type, songs }: Options, playable: Set<string>) {
  return savedCatalogItems(userId, playable).flatMap(({ item, time }) => {
    // Apps from before song favorites don't know the kind, so a client asks for it.
    if (item.kind === "song" && !songs) return [];
    const filter = item.kind === "song" ? "tracks" : item.kind + "s";
    return type === "all" || type === filter
      ? [{ time, entry: { kind: "catalog" as const, item } }]
      : [];
  });
}

function favoriteRows(user: RequestUser, options: Options) {
  const { keys, favorites } = getLibraryStars(user);
  const playable = new Set<string>();
  const rows: { time: number; entry: Entry }[] = [];
  let trackTotal = 0;
  for (const kind of kinds) {
    if (options.type !== "all" && kind !== options.type) continue;
    const entity = entities[kind];
    if (!favorites[entity].size) continue;
    const items = getPlayableFavorites(kind, favorites, { ensureRollups: false });
    if (kind === "tracks") trackTotal = items.length;
    for (const { id, time, key } of items) {
      playable.add(entity + ":" + key);
      rows.push({ time, entry: { kind, id } });
    }
  }
  rows.push(...catalogRows(user.id, options, playable));
  return { keys, rows, trackTotal };
}

export function favoritePage(user: RequestUser, options: Options) {
  ensureLibraryRollups(db);
  const { keys, rows, trackTotal } = favoriteRows(user, options);
  const direction = options.direction === "desc" ? 1 : -1;
  rows.sort((a, b) => direction * (a.time - b.time));
  const size = pageSize(options.pageSize ?? 100, 100);
  const offset = (pageNumber(options.page ?? 1) - 1) * size;
  const entries = rows.slice(offset, offset + size).map((row) => row.entry);
  const pages = kinds.flatMap((kind) => {
    const ids = entries.flatMap((entry) => (entry.kind === kind ? [entry.id] : []));
    return ids.length
      ? [toPublicLibrary(hydrateFavoriteItems(kind, ids, { ensureRollups: false }), keys)]
      : [];
  });
  return { entries, pages, total: rows.length, trackTotal };
}
