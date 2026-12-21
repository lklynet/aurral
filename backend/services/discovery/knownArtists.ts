import { createHash } from "node:crypto";
import { db, getDatabaseRevision } from "../../config/db-sqlite.ts";
import type { LibraryArtistsRow, LibraryTracksRow } from "../../db/rows.ts";
import { buildArtistMatchKeySet, type ArtistMatchFields } from "../../../lib/artistMatch.ts";
import {
  isVariousArtistsCredit,
  resolveTrackPerformer,
  VARIOUS_ARTISTS_MBID,
} from "../../../lib/artistCredit.ts";
import { withoutFeaturedArtists } from "../trackMatching/titleText.ts";
import { FAVORITE_CREDITS_SQL } from "./favoriteArtists.ts";

const MIN_KNOWN_PLAYS = 3;

const knownArtistsStmt = db.prepare<
  [{ userId: number; minPlays: number }],
  {
    name: LibraryArtistsRow["name"] | null;
    mbid: LibraryArtistsRow["mbid"];
    artist_name: LibraryTracksRow["artist_name"];
  }
>(`
  SELECT artist AS name,
         MAX(CASE WHEN LOWER(COALESCE(artist_mbid, '')) != '${VARIOUS_ARTISTS_MBID}' THEN artist_mbid END) AS mbid,
         NULL AS artist_name
  FROM taste_plays
  WHERE user_id = @userId AND artist != ''
  GROUP BY artist COLLATE NOCASE
  HAVING COUNT(*) >= @minPlays
  UNION ALL
  ${FAVORITE_CREDITS_SQL}
  UNION ALL
  SELECT artist AS name, NULL AS mbid, NULL AS artist_name
  FROM spotify_import_artists
  WHERE user_id = @userId AND (plays >= @minPlays OR liked_tracks > 0 OR followed = 1)
`);

const knownArtistRowsCache = new Map<number, ArtistMatchFields[]>();
let knownArtistRowsRevision: string | undefined;

const readKnownArtistRows = (userId: number): ArtistMatchFields[] => {
  const revision = getDatabaseRevision();
  if (revision !== knownArtistRowsRevision) {
    knownArtistRowsCache.clear();
    knownArtistRowsRevision = revision;
  }
  const cached = knownArtistRowsCache.get(userId);
  if (cached) return cached;
  const rows = knownArtistsStmt.all({ userId, minPlays: MIN_KNOWN_PLAYS }).flatMap((row) => {
    const performer = resolveTrackPerformer(
      { artistName: withoutFeaturedArtists(row.artist_name) },
      { artistName: row.name, artistMbid: row.mbid },
    );
    return performer.name && !isVariousArtistsCredit(performer.name)
      ? [{ artistName: performer.name, mbid: performer.mbid }]
      : [];
  });
  if (knownArtistRowsCache.size >= 64) knownArtistRowsCache.clear();
  knownArtistRowsCache.set(userId, rows);
  return rows;
};

export const getUserKnownArtistKeys = (
  userId: number | null,
  extra: readonly ArtistMatchFields[] = [],
) => {
  if (userId == null || userId <= 0) return buildArtistMatchKeySet(extra);
  return buildArtistMatchKeySet([...readKnownArtistRows(userId), ...extra]);
};

export const artistKeySetSignature = (keys: ReadonlySet<string>) =>
  keys.size === 0
    ? ""
    : createHash("sha1")
        .update([...keys].sort().join("\0"))
        .digest("hex");
