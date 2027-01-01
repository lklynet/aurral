import { formatArtistCredit } from "../../../lib/artistCredit.ts";
import { db } from "../../config/db-sqlite.ts";
import {
  readAudioTags,
  releaseEditionTags,
  UnsupportedTagFormatError,
  writeAudioTags,
} from "../audioTags.ts";
import { releaseTrackTitles } from "../libraryStore/editions.ts";
import { logger } from "../logger.ts";
import type {
  NormalizedAlbum,
  NormalizedRelease,
  NormalizedTrack,
} from "../providers/metadataMappers.ts";
import { isSameSongAtPlace } from "../trackMatching/songIdentity.ts";
import { adoptLibraryFileIdentity } from "./fileIdentity.ts";
import { musicBrainzTags, resolveCatalogGenresForAlbum } from "./tagFill.ts";
import { heldRecordings } from "./trackMatch.ts";

type AlbumFile = {
  path: string;
  source: string;
  track_id: number;
  mbid: string | null;
  title: string;
  durationMs: number | null;
};

const albumFilesStmt = db
  .prepare<[number], number>(
    "SELECT id FROM library_media_files WHERE album_id = ? AND available = 1 ORDER BY id",
  )
  .pluck();
const albumFileStmt = db.prepare<[number], AlbumFile>(
  `SELECT file.path, file.source, file.track_id, track.mbid, track.title,
     file.duration_ms AS durationMs
   FROM library_media_files AS file
   JOIN library_tracks AS track ON track.id = file.track_id
   WHERE file.id = ?`,
);
const trackPlacesStmt = db.prepare<[number, number], { disc: number; number: number }>(
  `SELECT disc_number AS disc, track_number AS number
   FROM library_album_tracks WHERE album_id = ? AND track_id = ?`,
);

// The file's recording on the release. When the release lists it more than
// once, only the file's own tags can tell which position it is. A file without
// a recording ID, as on an album just matched by hand, is the song at its place.
async function releaseTrack(albumId: number, release: NormalizedRelease, file: AlbumFile) {
  const { mbid } = file;
  if (!mbid) {
    const places = trackPlacesStmt.all(albumId, file.track_id);
    return release.tracks.find(
      (track) =>
        places.some(
          (place) =>
            place.number === track.trackNumber && (place.disc || 1) === (track.mediumNumber || 1),
        ) &&
        releaseTrackTitles(track).some((title) =>
          isSameSongAtPlace({ title, durationMs: track.durationMs }, file),
        ),
    );
  }
  const found = release.tracks.filter(
    (track) => track.recordingId === mbid || track.oldRecordingIds.includes(mbid),
  );
  if (found.length <= 1) return found[0] ?? null;
  const tags = await readAudioTags(file.path);
  const atPlace = found.filter(
    (track) =>
      track.trackNumber === tags.trackNumber &&
      (track.mediumNumber || 1) === (tags.discNumber || 1),
  );
  const [singleMatch] = atPlace;
  return atPlace.length === 1 && singleMatch ? singleMatch : null;
}

// The tags a release gives a file. A tag the release has no value for is
// cleared, because the value in the file belongs to the old release. The
// metadata has no barcode or catalog number, so those are always cleared.
function resolveEditionArtists(
  credits: NonNullable<NormalizedTrack["credits"]>,
  artist: string | undefined,
) {
  if (credits.length) return credits.map((credit) => credit.name);
  return artist ? [artist] : [];
}

function editionTags(
  group: NormalizedAlbum,
  release: NormalizedRelease,
  track: NormalizedTrack,
  fallbackGenres: readonly string[] = [],
) {
  const found = musicBrainzTags(group, { release, track }, fallbackGenres);
  const disc = track.mediumNumber || 1;
  const credits = track.credits ?? [];
  const artist = credits.length ? formatArtistCredit(credits) : found.artist;
  const edition = releaseEditionTags(release, disc, track);
  const values = {
    title: found.title,
    album: release.title || group.title,
    artist,
    artists: resolveEditionArtists(credits, artist),
    albumArtist: found.albumArtist,
    albumArtistMbid: found.albumArtistMbid,
    artistMbid: credits.length
      ? credits.flatMap((credit) => (credit.mbid ? [credit.mbid] : []))
      : found.artistMbid,
    trackNumber: found.trackNumber,
    discNumber: found.discNumber,
    recordingMbid: found.recordingMbid,
    releaseGroupMbid: found.releaseGroupMbid,
    releaseMbid: found.releaseMbid,
    ...(found.genres.length && { genres: found.genres }),
    ...edition.values,
    date: release.releaseDate,
  };
  return { values, clear: edition.clear };
}

// Retags the files Aurral owns to match the release chosen for their album.
// Files in other folders and songs that are not on the release keep their
// tags. The choice is already saved, so one file that cannot be written does
// not fail the others.
export async function retagLibraryAlbum(
  albumId: number,
  group: NormalizedAlbum,
  release: NormalizedRelease,
) {
  let updated = 0;
  const unchanged: string[] = [];
  const failed: string[] = [];
  const albumFallbackGenres = await resolveCatalogGenresForAlbum(group, null, {
    fetchArtist: true,
  });
  // Retagging one file can move the album's other files to the songs it lists,
  // so each file is read in its turn.
  for (const id of albumFilesStmt.all(albumId)) {
    const file = albumFileStmt.get(id);
    if (!file) continue;
    if (file.source !== "aurral") {
      unchanged.push(file.title);
      continue;
    }
    try {
      const track = await releaseTrack(albumId, release, file);
      if (!track || heldRecordings(albumId, file.track_id).has(track.recordingId)) {
        unchanged.push(file.title);
        continue;
      }
      const trackGenres = albumFallbackGenres.length
        ? albumFallbackGenres
        : await resolveCatalogGenresForAlbum(group, track, { fetchArtist: false });
      const { values, clear } = editionTags(group, release, track, trackGenres);
      await writeAudioTags(file.path, values, { clear });
      await adoptLibraryFileIdentity(file.path);
      updated += 1;
    } catch (error) {
      if (error instanceof UnsupportedTagFormatError) {
        unchanged.push(file.title);
        continue;
      }
      logger.warn("library", "Could not retag a file for its album's edition", {
        path: file.path,
        message: error instanceof Error ? error.message : String(error),
      });
      failed.push(file.title);
    }
  }
  return { updated, unchanged, failed };
}
