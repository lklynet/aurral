import { useMemo } from "react";
import { useMutation, useMutationState } from "@tanstack/react-query";
import { useToast } from "../contexts/ToastContext";
import { downloadTrackToLibrary } from "../utils/api/endpoints/library.ts";
import { formatTrackDownloadMessage } from "../utils/trackDownloadLabel.ts";
import { getApiErrorMessage } from "../utils/api/errors.ts";

type AddTrackRequest = {
  payload: Parameters<typeof downloadTrackToLibrary>[0];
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
      showSuccess(formatTrackDownloadMessage(payload.trackName, result));
    } catch (err) {
      showError(getApiErrorMessage(err, "Couldn’t add the track to your Library"));
    } finally {
      sending.delete(savingKey);
    }
  };

  return { savingKeys, addTrackToLibrary };
}
