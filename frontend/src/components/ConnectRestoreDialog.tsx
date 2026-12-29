import { useId, useState, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { useModalDialog } from "../hooks/useModalDialog.ts";
import { formatBytes } from "../pages/Settings/utils/formatBytes";
import type { backupClient } from "../utils/api/clients/backup.ts";
import type { onboardingRestoreClient } from "../utils/api/clients/onboarding.ts";
import { getApiErrorMessage, readApiError } from "../utils/api/errors.ts";
import { formatBackupDate } from "../utils/backupDate.ts";
import { reloadAfterRestart } from "../utils/restart.ts";
import { DotLoader } from "./DotLoader";
import { ExternalLink } from "./icons";
import { ModalBackdrop } from "./ModalBackdrop";
import "./ConnectRestoreDialog.css";

type RestoreClient = typeof backupClient.connect.restore | typeof onboardingRestoreClient;
type Backups = Extract<
  InferResponseType<typeof onboardingRestoreClient.$get, 200>,
  { status: "ready" }
>["backups"];

const POLL_MS = 2500;

function BackupList({
  backups,
  selected,
  disabled,
  onSelect,
}: {
  backups: Backups;
  selected: string | undefined;
  disabled: boolean;
  onSelect: (id: string) => void;
}) {
  const severalServers = new Set(backups.map(({ serverName }) => serverName)).size > 1;
  return (
    <div className="connect-restore__list" role="radiogroup" aria-label="Backups">
      {backups.map(({ id, serverName, size, createdAt }) => (
        <label key={id} className="connect-restore__backup">
          <input
            type="radio"
            name="connect-restore"
            checked={id === selected}
            disabled={disabled}
            onChange={() => onSelect(id)}
          />
          <span className="connect-restore__when">
            {formatBackupDate(createdAt)}
            {severalServers ? <span>{serverName}</span> : null}
          </span>
          <span className="connect-restore__size">{formatBytes(size)}</span>
        </label>
      ))}
    </div>
  );
}

function useConnectRestore(client: RestoreClient) {
  const [selected, setSelected] = useState<string>();
  const request = useQuery({
    queryKey: ["connect-restore", "request"],
    queryFn: () => parseResponse(client.$post()),
    gcTime: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const restore = useMutation({
    mutationFn: (id: string) => parseResponse(client.apply.$post({ json: { id } })),
    onSuccess: () => void reloadAfterRestart(),
  });
  const code = request.data?.code;
  const status = useQuery({
    queryKey: ["connect-restore", "status", code],
    queryFn: ({ signal }) => parseResponse(client.$get({}, { init: { signal } })),
    enabled: code !== undefined,
    gcTime: 0,
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.status === "ready" ||
      readApiError(query.state.error).error === "restore_expired"
        ? false
        : POLL_MS,
  });
  const expired = readApiError(status.error).error === "restore_expired";
  const backups = status.data?.status === "ready" ? status.data.backups : null;
  return {
    request: request.data,
    requestError:
      request.error || expired
        ? getApiErrorMessage(request.error ?? status.error, "Couldn't reach aurral.org. Try again.")
        : null,
    startAgain: () => void request.refetch(),
    backups,
    selected: selected ?? backups?.[0]?.id,
    setSelected,
    restore,
  };
}

type RestoreState = ReturnType<typeof useConnectRestore>;

function restoreView(state: RestoreState): {
  body: string;
  content?: ReactNode;
  action?: ReactNode;
} {
  const { request, requestError, backups, selected, restore } = state;
  if (restore.isSuccess) {
    return { body: "Aurral is restarting. This page reloads when it is back." };
  }
  if (requestError) {
    return {
      body: requestError,
      action: (
        <button type="button" className="btn btn-primary" onClick={state.startAgain}>
          Try again
        </button>
      ),
    };
  }
  if (backups?.length === 0) {
    return { body: "This Aurral account has no backups yet." };
  }
  if (backups) {
    return {
      body: "Replaces everything on this server, then restarts Aurral. Your aurral.dev address moves here too.",
      content: (
        <BackupList
          backups={backups}
          selected={selected}
          disabled={restore.isPending}
          onSelect={state.setSelected}
        />
      ),
      action: (
        <button
          type="button"
          className="btn btn-danger"
          disabled={restore.isPending}
          onClick={() => {
            if (selected) restore.mutate(selected);
          }}
        >
          {restore.isPending ? <DotLoader size="sm" label={null} /> : null}
          {restore.isPending ? "Restoring…" : "Restore"}
        </button>
      ),
    };
  }
  return {
    body: "Sign in on aurral.org to find your backups. Check that it shows this code.",
    content: request ? (
      <>
        <p className="connect-restore__code">{request.code}</p>
        <p className="connect-restore__waiting" role="status">
          <DotLoader size="xs" label={null} />
          Waiting for you to approve
        </p>
      </>
    ) : (
      <DotLoader />
    ),
    action: request ? (
      <a className="btn btn-primary" href={request.url} target="_blank" rel="noreferrer">
        Open aurral.org
        <ExternalLink aria-hidden="true" />
      </a>
    ) : null,
  };
}

export default function ConnectRestoreDialog({
  client,
  onClose,
}: {
  client: RestoreClient;
  onClose: () => void;
}) {
  const titleId = useId();
  const bodyId = useId();
  const state = useConnectRestore(client);
  const busy = state.restore.isPending || state.restore.isSuccess;
  const { dialogRef, handleBackdropClick } = useModalDialog({
    open: true,
    onClose,
    closeDisabled: busy,
  });
  const { body, content, action } = restoreView(state);

  return (
    <ModalBackdrop onClick={handleBackdropClick}>
      <div
        ref={dialogRef}
        className="artist-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        tabIndex={-1}
      >
        <h3 id={titleId} className="artist-modal__title">
          {state.restore.isSuccess ? "Restoring" : "Restore from Connect"}
        </h3>
        <p id={bodyId} className="artist-modal__subcopy">
          {body}
        </p>
        {content}
        {state.restore.error ? (
          <p className="artist-modal__error" role="alert">
            {getApiErrorMessage(state.restore.error, "Couldn't restore this backup.")}
          </p>
        ) : null}
        {state.restore.isSuccess ? null : (
          <div className="artist-modal__actions">
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            {action}
          </div>
        )}
      </div>
    </ModalBackdrop>
  );
}
