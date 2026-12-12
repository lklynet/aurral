import { db } from "../config/db-sqlite.ts";
import type { SubsonicStarChangesRow } from "../db/rows.ts";
import { getLibraryIndexLastModified } from "./libraryQueryService.ts";
const touchStarsStmt = db.prepare(
  `INSERT INTO subsonic_star_changes (user_id, changed_at) VALUES (?, ?)
   ON CONFLICT(user_id) DO UPDATE SET changed_at = excluded.changed_at`,
);
export const getStarsChangedStmt = db.prepare<[number], Pick<SubsonicStarChangesRow, "changed_at">>(
  "SELECT changed_at FROM subsonic_star_changes WHERE user_id = ?",
);

// Clients compare lastModified for equality/greater-than, so a star change must land strictly after
// both the previous star timestamp and the library timestamp even on a fast clock.
export const touchStars = (userId: number) => {
  const previous = Number(getStarsChangedStmt.get(userId)?.changed_at) || 0;
  const floor = Math.max(previous, getLibraryIndexLastModified() ?? 0);
  touchStarsStmt.run(userId, Math.max(Date.now(), floor + 1));
};
