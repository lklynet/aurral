import { useState } from "react";
import { useToast } from "../../contexts/ToastContext";
import { requestAlbumFromSearch } from "../../utils/api/endpoints/library.ts";
import { describeAlbumRequestResult } from "../../utils/albumAddAction.ts";
import { buildAlbumRetryPayload } from "../../utils/albumStatus.ts";
import type { LibraryAlbum, LibraryArtist } from "../../utils/libraryPageData.ts";
import { queryClient, queryKeys } from "../../queryClient.ts";
import { getApiErrorMessage } from "../../utils/api/errors.ts";

async function requestExistingLibraryAlbum(params: {
  libraryAlbum: LibraryAlbum;
  libraryArtist: LibraryArtist | null | undefined;
  title: string;
  showSuccess: (message: string) => void;
  onLibraryAlbumRequested: () => Promise<void> | void;
}) {
  const result = await requestAlbumFromSearch(
    buildAlbumRetryPayload({ album: params.libraryAlbum, artist: params.libraryArtist }),
  );
  const queued = result.jobIds.length || 0;
  const label = queued === 1 ? "track" : "tracks";
  params.showSuccess(
    queued > 0 ? `Queued ${queued} ${label} from ${params.title}` : `Monitoring ${params.title}`,
  );
  await params.onLibraryAlbumRequested();
}

async function requestReleaseGroupAlbum(params: {
  releaseGroupMbid: string;
  albumTitle: string;
  title: string;
  artistMbid: string | null;
  artistName: string;
  releaseMbid?: string;
  showInfo: (message: string) => void;
  showSuccess: (message: string) => void;
}) {
  const result = await requestAlbumFromSearch({
    albumMbid: params.releaseGroupMbid,
    albumName: params.albumTitle,
    artistMbid: params.artistMbid,
    artistName: params.artistName,
    releaseMbid: params.releaseMbid,
  });
  await queryClient.invalidateQueries({
    queryKey: queryKeys.libraryAlbumLookup([params.releaseGroupMbid]),
  });
  const outcome = describeAlbumRequestResult(result, params.title);
  const notify = outcome.kind === "info" ? params.showInfo : params.showSuccess;
  notify(outcome.message);
}

export function useAlbumDownload({
  releaseGroupMbid,
  albumTitle,
  artistMbid,
  artistName,
  libraryAlbum,
  libraryArtist,
  releaseMbid,
  onLibraryAlbumRequested,
}: {
  releaseGroupMbid: string | null;
  albumTitle: string;
  artistMbid: string | null;
  artistName: string;
  libraryAlbum: LibraryAlbum | null;
  libraryArtist: LibraryArtist | null | undefined;
  releaseMbid?: string;
  onLibraryAlbumRequested: () => Promise<void> | void;
}) {
  const { showError, showInfo, showSuccess } = useToast();
  const [requesting, setRequesting] = useState(false);
  const downloadAlbum = async () => {
    if (requesting || !(libraryAlbum || releaseGroupMbid)) return;
    const title = albumTitle || "album";
    setRequesting(true);
    try {
      if (libraryAlbum) {
        await requestExistingLibraryAlbum({
          libraryAlbum,
          libraryArtist,
          title,
          showSuccess,
          onLibraryAlbumRequested,
        });
      } else if (releaseGroupMbid) {
        await requestReleaseGroupAlbum({
          releaseGroupMbid,
          albumTitle,
          title,
          artistMbid,
          artistName,
          releaseMbid,
          showInfo,
          showSuccess,
        });
      }
    } catch (requestError) {
      showError(
        `Could not download ${albumTitle || "the album"}: ${getApiErrorMessage(
          requestError,
          "Try again.",
        )}`,
      );
    } finally {
      setRequesting(false);
    }
  };

  return { downloadAlbum, requesting };
}
