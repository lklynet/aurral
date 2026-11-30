import { db } from "../config/db-sqlite.ts";

// What the torrent sources finished downloading, kept after their download
// jobs are pruned or cancelled. A download job's row answers "did Aurral grab
// this release before", but it never holds the torrent's infohash, and its
// download client tag is deliberately released once the job is done. This
// table keeps the handle a reuse attempt needs: qBittorrent confirms the
// torrent, the filesystem confirms the file.
//
// The rows are never authoritative on their own — a torrent can be deleted
// (removeSeededTorrents removes finished ones with their files), so every
// reuse re-checks qBittorrent and the disk, and marks a row stale when the
// torrent is gone.

type AcquiredReleaseRow = {
  infohash: string;
  source: string;
  release_mbid: string | null;
  release_group_mbid: string | null;
  album_mbid: string | null;
  save_path: string | null;
  release_title: string | null;
  status: string;
  completed_at: number | null;
};

export type AcquiredRelease = {
  infohash: string;
  source: string;
  releaseMbid: string | null;
  releaseGroupMbid: string | null;
  albumMbid: string | null;
  savePath: string | null;
  releaseTitle: string | null;
  status: string;
  completedAt: number | null;
};

const toAcquiredRelease = (row: AcquiredReleaseRow): AcquiredRelease => ({
  infohash: row.infohash,
  source: row.source,
  releaseMbid: row.release_mbid,
  releaseGroupMbid: row.release_group_mbid,
  albumMbid: row.album_mbid,
  savePath: row.save_path,
  releaseTitle: row.release_title,
  status: row.status,
  completedAt: row.completed_at,
});

const recordStmt = db.prepare<
  [string, string, string | null, string | null, string | null, string | null],
  AcquiredReleaseRow
>(`
  INSERT INTO acquired_releases
    (infohash, source, release_mbid, release_group_mbid, album_mbid, release_title, status)
  VALUES (?, ?, ?, ?, ?, ?, 'acquiring')
  ON CONFLICT(infohash) DO UPDATE SET
    release_mbid = coalesce(acquired_releases.release_mbid, excluded.release_mbid),
    release_group_mbid = coalesce(acquired_releases.release_group_mbid, excluded.release_group_mbid),
    album_mbid = coalesce(acquired_releases.album_mbid, excluded.album_mbid),
    release_title = coalesce(acquired_releases.release_title, excluded.release_title),
    status = 'acquiring'
  RETURNING *
`);

const completedStmt = db.prepare<[string, number, string], AcquiredReleaseRow>(`
  UPDATE acquired_releases
  SET status = 'acquired', save_path = ?, completed_at = ?
  WHERE infohash = ?
  RETURNING *
`);

const staleStmt = db.prepare<[string], AcquiredReleaseRow>(`
  UPDATE acquired_releases SET status = 'stale' WHERE infohash = ? RETURNING *
`);

const linkAlbumStmt = db.prepare<[string, string], AcquiredReleaseRow>(`
  UPDATE acquired_releases SET album_mbid = ?
  WHERE infohash = ? AND coalesce(album_mbid, '') = ''
  RETURNING *
`);

const findForAlbumStmt = db.prepare<[string, string, string, string], AcquiredReleaseRow>(`
  SELECT * FROM acquired_releases
  WHERE status <> 'stale'
    AND (
      (release_mbid IS NOT NULL AND release_mbid <> '' AND lower(trim(release_mbid)) = lower(trim(?)))
      OR (album_mbid IS NOT NULL AND album_mbid <> '' AND lower(trim(album_mbid)) = lower(trim(?)))
      OR (release_group_mbid IS NOT NULL AND release_group_mbid <> '' AND lower(trim(release_group_mbid)) = lower(trim(?)))
    )
    AND (source = ? )
  ORDER BY completed_at DESC
`);

export function recordAcquiredRelease({
  source,
  infohash,
  releaseMbid = null,
  releaseGroupMbid = null,
  albumMbid = null,
  releaseTitle = null,
}: {
  source: string;
  infohash: string;
  releaseMbid?: string | null;
  releaseGroupMbid?: string | null;
  albumMbid?: string | null;
  releaseTitle?: string | null;
}) {
  const trimmedInfohash = String(infohash || "").trim();
  if (!trimmedInfohash) return null;
  const row = recordStmt.get(
    trimmedInfohash,
    String(source || "qbittorrent"),
    String(releaseMbid || "").trim() || null,
    String(releaseGroupMbid || "").trim() || null,
    String(albumMbid || "").trim() || null,
    String(releaseTitle || "").trim() || null,
  );
  return row ? toAcquiredRelease(row) : null;
}

export function markAcquiredReleaseCompleted(infohash: string, savePath: string | null) {
  return completedStmt.get(String(savePath || ""), Date.now(), String(infohash || "").trim())
    ? true
    : false;
}

export function markAcquiredReleaseStale(infohash: string) {
  staleStmt.run(String(infohash || "").trim());
}

// The source knows the release's MBIDs but not the album's, so the album
// MBID is filled in from the job that first reuses the release.
export function linkAcquiredReleaseAlbum(infohash: string, albumMbid: string | null) {
  const trimmed = String(albumMbid || "").trim();
  if (!trimmed) return;
  linkAlbumStmt.run(trimmed, String(infohash || "").trim());
}

export function findAcquiredReleasesForAlbum({
  source,
  albumMbid,
  releaseMbid,
  releaseGroupMbid,
}: {
  source: string;
  albumMbid?: string | null;
  releaseMbid?: string | null;
  releaseGroupMbid?: string | null;
}) {
  return findForAlbumStmt
    .all(
      String(releaseMbid || "").trim(),
      String(albumMbid || "").trim(),
      String(releaseGroupMbid || "").trim(),
      String(source || "qbittorrent"),
    )
    .map(toAcquiredRelease);
}
