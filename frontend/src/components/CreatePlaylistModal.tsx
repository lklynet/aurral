import { lazy, Suspense, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { useStaticPlaylists } from "../hooks/useStaticPlaylists";
import { staticPlaylistsClient } from "../utils/api/clients/staticPlaylists.ts";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import {
  type normalizePlaylistTrackEntry,
  reserveUniquePlaylistName,
} from "../utils/staticPlaylists.ts";
import { DotLoader } from "./DotLoader";
import { Plus, SlidersHorizontal } from "./icons";
import { ModalShell, PlaylistFields } from "./PlaylistModals";

const SmartPlaylistEditor = lazy(() => import("../pages/playlists/smart/SmartPlaylistEditor"));

export default function CreatePlaylistModal({
  tracks,
  offerSmart,
  onCreated,
  onClose,
}: {
  tracks?: NonNullable<ReturnType<typeof normalizePlaylistTrackEntry>>[];
  offerSmart?: boolean;
  onCreated?: (id: string) => void;
  onClose: () => void;
}) {
  const { hasFeature } = useAuth();
  const [smart, setSmart] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const { showSuccess } = useToast();
  const { staticPlaylists, loadStaticPlaylists } = useStaticPlaylists();
  const [name, setName] = useState(() =>
    reserveUniquePlaylistName(staticPlaylists, tracks ? "Queue" : "Playlist"),
  );
  const [description, setDescription] = useState("");
  const { mutate, error, isPending } = useMutation({
    mutationFn: () =>
      parseResponse(
        staticPlaylistsClient["static-playlists"].$post({
          json: { name: name.trim(), description: description.trim() || null, tracks },
        }),
      ),
    onSuccess: async ({ playlistId }) => {
      showSuccess(`Created ${name.trim()}`);
      onClose();
      await loadStaticPlaylists();
      onCreated?.(playlistId);
    },
  });
  const canSave = !!name.trim() && !isPending && tracks?.length !== 0;
  const create = () => {
    if (canSave) mutate();
  };
  if (smart)
    return (
      <Suspense fallback={null}>
        <SmartPlaylistEditor onClose={onClose} onSaved={(id) => onCreated?.(id)} />
      </Suspense>
    );
  return (
    <ModalShell
      open
      initialFocusRef={nameRef}
      className="playlist-modal--create"
      title="New playlist"
      onClose={onClose}
      disableClose={isPending}
      footer={
        <>
          {offerSmart && hasFeature("smartPlaylists") && (
            <button
              type="button"
              className="btn btn-ghost"
              disabled={isPending}
              onClick={() => setSmart(true)}
            >
              <SlidersHorizontal />
              Smart playlist
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="btn btn-secondary"
            disabled={isPending}
          >
            Cancel
          </button>
          <button type="button" onClick={create} className="btn btn-primary" disabled={!canSave}>
            {isPending ? <DotLoader size="sm" label={null} /> : <Plus className="artist-icon-sm" />}
            Create playlist
          </button>
        </>
      }
    >
      <div className="playlist-modal__fields">
        <PlaylistFields
          nameRef={nameRef}
          name={name}
          description={description}
          onNameChange={setName}
          onDescriptionChange={setDescription}
          onSubmit={create}
          disabled={isPending}
        />
        {tracks?.length === 0 ? <p className="artist-error-text">No valid tracks to add</p> : null}
        {error ? (
          <p className="artist-error-text">
            {getApiErrorMessage(error, "Couldn’t create playlist")}
          </p>
        ) : null}
      </div>
    </ModalShell>
  );
}
