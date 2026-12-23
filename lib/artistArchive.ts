import * as v from "valibot";
import { artistReleaseKind, RELEASE_PAGE_SIZE } from "./artistDiscography.ts";
import type { NormalizedArtistAlbum } from "./metadataMappers.ts";

export const archiveQuery = v.object({
  q: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(120)), ""),
  page: v.optional(v.pipe(v.string(), v.toNumber(), v.safeInteger(), v.minValue(1)), "1"),
  size: v.optional(
    v.pipe(v.string(), v.toNumber(), v.safeInteger(), v.minValue(1), v.maxValue(100)),
    String(RELEASE_PAGE_SIZE),
  ),
  sort: v.optional(v.picklist(["date", "name", "popularity"]), "date"),
  dir: v.optional(v.picklist(["asc", "desc"])),
});

const archiveSearchWords = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .match(/[\p{Letter}\p{Number}]+/gu) ?? [];

function compareArchiveAlbums(
  left: { id: string; title: string; listeners: number; firstReleaseDate?: string | null },
  right: { id: string; title: string; listeners: number; firstReleaseDate?: string | null },
  sort: "date" | "name" | "popularity",
  dir: "asc" | "desc",
) {
  const titleOrder = left.title.localeCompare(right.title);
  let order: number;
  if (sort === "name") order = titleOrder;
  else if (sort === "popularity") order = left.listeners - right.listeners;
  else order = (left.firstReleaseDate ?? "").localeCompare(right.firstReleaseDate ?? "");
  return (dir === "asc" ? order : -order) || titleOrder || left.id.localeCompare(right.id);
}

export function artistArchive(
  albums: NormalizedArtistAlbum[],
  query: v.InferOutput<typeof archiveQuery>,
) {
  const {
    page: requestedPage,
    size: archivePageSize,
    q,
    sort,
    dir = sort === "name" ? "asc" : "desc",
  } = query;
  const words = archiveSearchWords(q);
  const matching = albums.filter((album) => {
    if (artistReleaseKind(album) !== "archive") return false;
    if (!words.length) return true;
    const text = archiveSearchWords(`${album.title} ${album.firstReleaseDate ?? ""}`).join(" ");
    return words.every((word) => text.includes(word));
  });
  const total = matching.length;
  const pageCount = Math.ceil(total / archivePageSize);
  const page = Math.min(requestedPage, Math.max(pageCount, 1));
  const offset = (page - 1) * archivePageSize;
  const items = matching
    .sort((left, right) => compareArchiveAlbums(left, right, sort, dir))
    .slice(offset, offset + archivePageSize);
  return { items, total, pageCount, page };
}
