import { formatArtistCredit } from "../../../lib/artistCredit.ts";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import { db } from "../../config/db-sqlite.ts";
import { readAudioTags, UnsupportedTagFormatError, writeAudioTags } from "../audioTags.ts";
import { logger } from "../logger.ts";
import type {
  NormalizedAlbum,
  NormalizedRelease,
  NormalizedTrack,
} from "../providers/metadataMappers.ts";
import { adoptLibraryFileIdentity } from "./fileIdentity.ts";
import { musicBrainzTags } from "./tagFill.ts";
import { heldRecordings } from "./trackMatch.ts";

type AlbumFile = {
  path: string;
  source: string;
  track_id: number;
  mbid: string | null;
  title: string;
};

// The file's recording on the release. When the release lists it more than
// once, only the file's own tags can tell which position it is.
async function releaseTrack(release: NormalizedRelease, file: AlbumFile) {
  const { mbid } = file;
  if (!mbid) return null;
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

function editionTags(group: NormalizedAlbum, release: NormalizedRelease, track: NormalizedTrack) {
  const found = musicBrainzTags(group, { release, track });
  const disc = track.mediumNumber || 1;
  const credits = track.credits ?? [];
  const artist = credits.length ? formatArtistCredit(credits) : found.artist;
  const values = {
    title: found.title,
    album: release.title || group.title,
    artist,
    artists: resolveEditionArtists(credits, artist),
    artistMbid: credits.length
      ? credits.flatMap((credit) => (credit.mbid ? [credit.mbid] : []))
      : found.artistMbid,
    trackNumber: found.trackNumber,
    discNumber: found.discNumber,
    trackTotal: release.tracks.filter((entry) => (entry.mediumNumber || 1) === disc).length,
    recordingMbid: found.recordingMbid,
    releaseGroupMbid: found.releaseGroupMbid,
    releaseMbid: found.releaseMbid,
    releaseTrackMbid: UUID_REGEX.test(track.id) ? track.id : "",
    releaseCountry: release.country[0] ?? "",
    label: release.label,
    media: release.media.find((entry) => entry.position === disc)?.format ?? "",
    date: release.releaseDate,
  };
  const optional = ["releaseTrackMbid", "releaseCountry", "label", "media"] as const;
  const clear = [
    ...optional.filter((field) => !values[field].length),
    "barcode" as const,
    "catalogNumber" as const,
  ];
  return { values, clear };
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
  const files = db
    .prepare<[number], AlbumFile>(
      `SELECT file.path, file.source, file.track_id, track.mbid, track.title
       FROM library_media_files AS file
       JOIN library_tracks AS track ON track.id = file.track_id
       WHERE file.album_id = ? AND file.available = 1
       ORDER BY file.id`,
    )
    .all(albumId);
  let updated = 0;
  const unchanged: string[] = [];
  const failed: string[] = [];
  for (const file of files) {
    if (file.source !== "aurral") {
      unchanged.push(file.title);
      continue;
    }
    try {
      const track = await releaseTrack(release, file);
      if (!track || heldRecordings(albumId, file.track_id).has(track.recordingId)) {
        unchanged.push(file.title);
        continue;
      }
      const { values, clear } = editionTags(group, release, track);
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
