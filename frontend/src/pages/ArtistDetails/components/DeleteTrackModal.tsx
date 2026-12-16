import { useId } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { DotLoader } from "../../../components/DotLoader";
import { Heart, ListMusic } from "../../../components/icons";
import { useAuth } from "../../../contexts/AuthContext";
import { libraryTracksClient } from "../../../utils/api/clients/libraryTracks.ts";
import { useModalDialog } from "../../../hooks/useModalDialog.ts";
import { ModalBackdrop } from "../../../components/ModalBackdrop";

interface DeleteTrackModalProps {
  show: boolean;
  trackId: string | number;
  title?: string | null;
  hasFile?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  deleting?: boolean;
}

function useTrackUsage(trackId: string | number, show: boolean) {
  const { user, hasFeature } = useAuth();
  return useQuery({
    queryKey: ["track-usage", user?.id, trackId],
    queryFn: ({ signal }) =>
      parseResponse(
        libraryTracksClient.tracks[":id"].usage.$get(
          { param: { id: encodeURIComponent(trackId) } },
          { init: { signal } },
        ),
      ),
    enabled: show && hasFeature("trackUsage"),
    gcTime: 0,
  });
}

function usageDetails({ data, isLoading, isError }: ReturnType<typeof useTrackUsage>) {
  if (isLoading) return "Checking playlists and Favorites…";
  if (isError) return "Couldn’t check playlists and Favorites.";
  if (!data) return null;
  const { playlists, otherPlaylists, otherFavorites, favoritedByMe } = data;
  return (
    <>
      {playlists > 0 && (
        <div>
          <ListMusic aria-hidden="true" />
          <span>
            In{" "}
            <strong>
              {playlists} {playlists === 1 ? "playlist" : "playlists"}
            </strong>
            {playlistOwnership(playlists, otherPlaylists)}
          </span>
        </div>
      )}
      {(favoritedByMe || otherFavorites > 0) && (
        <div>
          <Heart aria-hidden="true" />
          <span>
            Favorited by <strong>{favoriteLabel(favoritedByMe, otherFavorites)}</strong>
          </span>
        </div>
      )}
    </>
  );
}

function playlistOwnership(total: number, others: number) {
  if (!others) return "";
  if (total === others) return total === 1 ? " owned by someone else" : " owned by others";
  return `, ${others} owned by others`;
}

function favoriteLabel(mine: boolean, others: number) {
  if (!others) return "you";
  const people = others === 1 ? "1 other person" : `${others} other people`;
  return mine ? `you and ${people}` : people;
}

function getDeleteTrackLabel(deleting: boolean | undefined, hasFile: boolean | undefined) {
  if (deleting) return hasFile ? "Deleting..." : "Removing...";
  return hasFile ? "Delete track" : "Remove track";
}

export function DeleteTrackModal({
  show,
  trackId,
  title,
  hasFile = true,
  onCancel,
  onConfirm,
  deleting,
}: DeleteTrackModalProps) {
  const titleId = useId();
  const descriptionId = useId();
  const usage = useTrackUsage(trackId, show);
  const { dialogRef } = useModalDialog({
    open: show,
    onClose: onCancel,
    closeDisabled: Boolean(deleting),
  });

  if (!show) return null;
  return (
    <ModalBackdrop>
      <div
        ref={dialogRef}
        className="artist-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        tabIndex={-1}
      >
        <h3 id={titleId} className="artist-modal__title">
          {hasFile ? "Delete track file" : "Remove track from library"}
        </h3>
        <div id={descriptionId} className="artist-modal__copy">
          {hasFile ? (
            <>
              Permanently delete <strong>{title || "this track"}</strong> from disk?
            </>
          ) : (
            <>
              Remove <strong>{title || "this track"}</strong> from the Library and stop future
              downloads?
            </>
          )}
          <div className="artist-modal__usage" role="status">
            {usageDetails(usage)}
          </div>
        </div>
        <div className="artist-modal__actions">
          <button onClick={onCancel} disabled={deleting} className="btn btn-secondary">
            Cancel
          </button>
          <button
            onClick={onConfirm}
            disabled={deleting || usage.isLoading}
            className="btn btn-danger"
          >
            {deleting ? <DotLoader size="sm" label={null} /> : null}
            {getDeleteTrackLabel(deleting, hasFile)}
          </button>
        </div>
      </div>
    </ModalBackdrop>
  );
}
