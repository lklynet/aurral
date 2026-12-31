import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { InferResponseType } from "hono/client";
import { parseResponse } from "hono/client";
import { useToast } from "../contexts/ToastContext";
import { updatesClient } from "../utils/api/clients/updates.ts";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import { DotLoader } from "./DotLoader";

export type SelfUpdate = NonNullable<
  InferResponseType<typeof updatesClient.$get, 200>["selfUpdate"]
>;

export function ServerUpdateFailure({ selfUpdate }: { selfUpdate: SelfUpdate | null }) {
  if (selfUpdate?.state !== "failed") return null;
  return (
    <p className="app-update-indicator__failed" role="alert">
      {selfUpdate.message}
    </p>
  );
}

export function ServerUpdateAction({ selfUpdate }: { selfUpdate: SelfUpdate }) {
  const queryClient = useQueryClient();
  const { showError } = useToast();
  const { mutate, isPending } = useMutation({
    mutationFn: () => parseResponse(updatesClient.install.$post()),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["updates"] }),
    onError: (error) => showError(getApiErrorMessage(error, "Couldn't start the update.")),
  });
  const updating = isPending || selfUpdate.state === "updating";
  const label = selfUpdate.state === "failed" ? "Try again" : "Update and restart";
  return (
    <button
      type="button"
      className="btn btn-sm btn-primary"
      disabled={updating}
      onClick={() => mutate()}
    >
      {updating ? <DotLoader size="xs" label={null} /> : null}
      {updating ? "Updating…" : label}
    </button>
  );
}
