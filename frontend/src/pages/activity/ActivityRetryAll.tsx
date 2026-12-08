import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { ConfirmModal } from "../../components/ConfirmModal";
import { RotateCcw } from "../../components/icons";
import { useAuth } from "../../contexts/AuthContext";
import { useToast } from "../../contexts/ToastContext";
import { queryClient, queryKeys } from "../../queryClient.ts";
import { playlistJobsClient } from "../../utils/api/clients/playlistJobs.ts";
import type { RetryAllStatus } from "../../../../lib/activity.ts";

const downloads = (count: number) => `${count} ${count === 1 ? "download" : "downloads"}`;

export default function ActivityRetryAll({
  status,
  count,
}: {
  status: RetryAllStatus;
  count: number;
}) {
  const { user } = useAuth();
  const { showSuccess, showError } = useToast();
  const [confirming, setConfirming] = useState(false);
  const retryAll = useMutation({
    mutationFn: () => parseResponse(playlistJobsClient.jobs.retry.$post({ query: { status } })),
    onSuccess: ({ retried, skipped }) => {
      const queued = `${downloads(retried)} queued again`;
      showSuccess(skipped > 0 ? `${queued}, ${skipped} could not be retried` : queued);
    },
    onError: () => showError("Failed to retry downloads."),
    onSettled: () => {
      setConfirming(false);
      void queryClient.invalidateQueries({ queryKey: queryKeys.activityRequests(user?.id) });
    },
  });

  return (
    <div className="activity-toolbar__group activity-toolbar__group--end">
      <button
        type="button"
        className="btn btn-secondary activity-toolbar__action"
        onClick={() => setConfirming(true)}
      >
        <RotateCcw aria-hidden="true" />
        <span>Retry all</span>
      </button>
      <ConfirmModal
        open={confirming}
        title={`Retry all ${status} downloads?`}
        body={`${downloads(count)} will be queued again.`}
        confirmLabel="Retry all"
        cancelLabel="Keep"
        tone="primary"
        busyLabel="Retrying"
        busy={retryAll.isPending}
        onCancel={() => setConfirming(false)}
        onConfirm={() => retryAll.mutate()}
      />
    </div>
  );
}
