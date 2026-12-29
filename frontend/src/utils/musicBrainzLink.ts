import { ExternalLink } from "../components/icons";
import type { LibraryMenuItem } from "../components/LibraryItemMenu";

function cleanMbid(value: string | null | undefined) {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function musicBrainzAlbumUrl(
  releaseMbid: string | null | undefined,
  releaseGroupMbid: string | null | undefined,
): string | null {
  const releaseGroup = cleanMbid(releaseGroupMbid);
  const release = cleanMbid(releaseMbid);
  if (release && release !== releaseGroup) {
    return `https://musicbrainz.org/release/${encodeURIComponent(release)}`;
  }
  if (releaseGroup) {
    return `https://musicbrainz.org/release-group/${encodeURIComponent(releaseGroup)}`;
  }
  return null;
}

export function musicBrainzAlbumMenuItemForAlbum(params: {
  editions: { viewing?: { id: string } | null; previewRelease?: string | null };
  libraryAlbum?: { mbid?: string | null } | null;
  releaseGroupMbid: string | null | undefined;
}): LibraryMenuItem | null {
  return musicBrainzAlbumMenuItem(
    params.editions.viewing?.id ?? params.editions.previewRelease ?? params.libraryAlbum?.mbid,
    params.releaseGroupMbid,
  );
}

export function musicBrainzAlbumMenuItem(
  releaseMbid: string | null | undefined,
  releaseGroupMbid: string | null | undefined,
): LibraryMenuItem | null {
  const href = musicBrainzAlbumUrl(releaseMbid, releaseGroupMbid);
  if (!href) return null;
  return {
    id: "musicbrainz",
    label: "View on MusicBrainz",
    icon: ExternalLink,
    href,
  };
}
