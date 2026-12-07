import { useMemo } from "react";
import { useMutation, useMutationState } from "@tanstack/react-query";
import { useToast } from "../contexts/ToastContext";
import { downloadTrackToLibrary } from "../utils/api/endpoints/library.ts";
import { type buildStaticPlaylistTrackPayload } from "../utils/staticPlaylists.ts";
import { getApiErrorMessage } from "../utils/api/errors.ts";

type AddTrackRequest = {
  payload: ReturnType<typeof buildStaticPlaylistTrackPayload>;
  savingKey: string;
};
const ADD_TRACK_MUTATION = ["library", "add-track"] as const;
const sending = new Set<string>();

export function useAddTrackToLibrary() {
  const { showError, showSuccess } = useToast();
  const { mutateAsync: downloadTrack } = useMutation({
    mutationKey: ADD_TRACK_MUTATION,
    mutationFn: ({ payload }: AddTrackRequest) => downloadTrackToLibrary(payload),
  });
  const pendingKeys = useMutationState({
    filters: { mutationKey: ADD_TRACK_MUTATION, status: "pending" },
    select: ({ state: { variables } }) =>
      typeof variables === "object" && variables !== null && "savingKey" in variables
        ? String(variables.savingKey)
        : "",
  });
  const savingKeys = useMemo(() => new Set(pendingKeys.filter(Boolean)), [pendingKeys]);

  const addTrackToLibrary = async (payload: AddTrackRequest["payload"], savingKey: string) => {
    if (!payload.artistName || !payload.trackName) {
      showError("Track details are incomplete");
      return;
    }
    if (!savingKey || sending.has(savingKey)) return;
    sending.add(savingKey);
    try {
      const result = await downloadTrack({ payload, savingKey });
      let message = `Added ${payload.trackName} to your library`;
      if (result.alreadyOwned) message = `${payload.trackName} is already in your library`;
      else if (result.queued) message = `Queued ${payload.trackName} for your library`;
      showSuccess(message);
    } catch (err) {
      showError(getApiErrorMessage(err, "Failed to add track to library"));
    } finally {
      sending.delete(savingKey);
    }
  };

  return { savingKeys, addTrackToLibrary };
}
