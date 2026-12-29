import { lazy, Suspense, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { ConfirmModal } from "../../../components/ConfirmModal";
import { DotLoader } from "../../../components/DotLoader";
import PillToggle from "../../../components/PillToggle";
import { useAuth } from "../../../contexts/AuthContext";
import { SettingsLink } from "../../../navigation/settingsRoute";
import { queryKeys } from "../../../queryClient.ts";
import { connectBackupQueryOptions } from "../../../queryOptions.ts";
import { backupClient } from "../../../utils/api/clients/backup.ts";
import { getApiErrorMessage } from "../../../utils/api/errors.ts";
import { formatBackupDate } from "../../../utils/backupDate.ts";
import { isReauthRequiredError, promptReauth } from "../../../utils/reauth.ts";
import { reloadAfterRestart } from "../../../utils/restart.ts";
import { useServerSettings } from "../SettingsProviders";
import { SettingsGroup, SettingsRow } from "../SettingsLayout";
import { formatBytes } from "../utils/formatBytes";

type Restore =
  | { step: "idle"; error?: string }
  | { step: "confirm"; file: File; uploading?: boolean }
  | { step: "restarting" };

const ConnectRestoreDialog = lazy(() => import("../../../components/ConnectRestoreDialog"));

async function withReauth<T>(request: () => Promise<T>) {
  try {
    return await request();
  } catch (error) {
    if (!isReauthRequiredError(error) || !(await promptReauth(error))) throw error;
    return request();
  }
}

type ConnectBackup = InferResponseType<typeof backupClient.connect.$get, 200>;

function nightlyHelp({ enabled, lastAt, lastSize, error, restoredAt }: ConnectBackup) {
  if (!enabled) {
    return "Aurral Connect saves an encrypted copy every night. Music files are not included.";
  }
  const last = lastAt ? `Last backup: ${formatBackupDate(lastAt)}` : null;
  if (error) return `${error} ${last ? `${last}.` : "Nothing is backed up yet."}`;
  if (!last) return restoredAt ? "The next backup runs tonight." : "Making the first backup.";
  return `${last} (${formatBytes(lastSize ?? 0)}). Keeps 7 nights and 4 weekly copies.`;
}

function NightlyBackupRow() {
  const { showError } = useServerSettings();
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const { data } = useQuery({
    ...connectBackupQueryOptions,
    refetchInterval: ({ state }) =>
      state.data?.enabled && !state.data.lastAt && !state.data.error && !state.data.restoredAt
        ? 3000
        : false,
  });
  const saved = (next: ConnectBackup) => {
    queryClient.setQueryData(queryKeys.connectBackup, next);
    setConfirming(false);
  };
  const turnOn = useMutation({
    mutationFn: () => withReauth(() => parseResponse(backupClient.connect.$post())),
    onSuccess: saved,
    onError: (error) => {
      if (!isReauthRequiredError(error))
        showError(getApiErrorMessage(error, "Couldn't turn on nightly backups."));
    },
  });
  const turnOff = useMutation({
    mutationFn: () => parseResponse(backupClient.connect.$delete()),
    onSuccess: saved,
  });
  if (!data) return null;

  let control: ReactNode;
  if (data.enabled) {
    control = (
      <PillToggle checked aria-label="Nightly backups" onChange={() => setConfirming(true)} />
    );
  } else if (data.available) {
    control = (
      <button
        type="button"
        className="btn btn-primary btn-sm"
        onClick={() => turnOn.mutate()}
        disabled={turnOn.isPending}
      >
        {turnOn.isPending ? <DotLoader size="xs" label={null} /> : null}
        Turn on
      </button>
    );
  } else {
    control = (
      <SettingsLink to="connect" className="btn btn-secondary btn-sm">
        Set up Connect
      </SettingsLink>
    );
  }

  return (
    <>
      <SettingsRow
        label="Nightly backups"
        help={nightlyHelp(data)}
        tone={data.enabled && data.error ? "error" : "default"}
      >
        {control}
      </SettingsRow>
      <ConfirmModal
        open={confirming}
        title="Turn off nightly backups?"
        body="This deletes the backups Connect has saved for this server."
        confirmLabel="Turn off"
        busyLabel="Turning off…"
        busy={turnOff.isPending}
        error={
          turnOff.error
            ? getApiErrorMessage(turnOff.error, "Couldn't turn off nightly backups.")
            : null
        }
        onCancel={() => {
          setConfirming(false);
          turnOff.reset();
        }}
        onConfirm={() => turnOff.mutate()}
      />
    </>
  );
}

export function BackupGroup() {
  const { showError } = useServerSettings();
  const { hasFeature } = useAuth();
  const connectBackups = hasFeature("connectBackups");
  const [restoringFromConnect, setRestoringFromConnect] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [downloading, setDownloading] = useState(false);
  const [restore, setRestore] = useState<Restore>({ step: "idle" });

  const download = async () => {
    setDownloading(true);
    try {
      const res = await withReauth(() => backupClient.$get());
      const url = URL.createObjectURL(await res.blob());
      const date = new Date().toLocaleDateString("en-CA");
      Object.assign(document.createElement("a"), {
        href: url,
        download: `aurral-backup-${date}.zip`,
      }).click();
      URL.revokeObjectURL(url);
    } catch (error) {
      if (!isReauthRequiredError(error))
        showError(getApiErrorMessage(error, "Couldn't create a backup."));
    } finally {
      setDownloading(false);
    }
  };

  const restoreFrom = async (file: File) => {
    setRestore({ step: "confirm", file, uploading: true });
    try {
      await parseResponse(
        backupClient.restore.$post(
          {},
          { headers: { "Content-Type": "application/zip" }, init: { body: file } },
        ),
      );
      setRestore({ step: "restarting" });
      await reloadAfterRestart();
    } catch (error) {
      setRestore({
        step: "idle",
        error: getApiErrorMessage(error, "Couldn't restore this backup."),
      });
    }
  };

  let restoreRow: ReactNode;
  if (restore.step === "confirm") {
    restoreRow = (
      <SettingsRow
        label={`Restore ${restore.file.name}?`}
        help="Everything on this server is replaced and everyone is signed out."
      >
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => setRestore({ step: "idle" })}
          disabled={restore.uploading}
        >
          Cancel
        </button>
        <button
          type="button"
          className="btn btn-danger btn-sm"
          onClick={() => void restoreFrom(restore.file)}
          disabled={restore.uploading}
        >
          {restore.uploading ? <DotLoader size="xs" label={null} /> : null}
          Restore
        </button>
      </SettingsRow>
    );
  } else if (restore.step === "restarting") {
    restoreRow = (
      <SettingsRow
        label="Restoring"
        help="Aurral is restarting. This page reloads when it is back."
      />
    );
  } else {
    restoreRow = (
      <SettingsRow
        label="Restore"
        help={
          restore.error ?? "Replaces everything on this server with a backup, then restarts Aurral."
        }
        tone={restore.error ? "error" : "default"}
      >
        <input
          ref={fileInput}
          type="file"
          accept=".zip,application/zip"
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) setRestore({ step: "confirm", file });
          }}
        />
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => fileInput.current?.click()}
        >
          {connectBackups ? "From a file" : "Choose backup"}
        </button>
        {connectBackups ? (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setRestoringFromConnect(true)}
          >
            From Connect
          </button>
        ) : null}
      </SettingsRow>
    );
  }

  return (
    <SettingsGroup title="Backup">
      {connectBackups ? <NightlyBackupRow /> : null}
      <SettingsRow
        label="Back up"
        help="Settings, users, playlists, history, and custom artwork. Music files are not included."
      >
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={download}
          disabled={downloading}
        >
          {downloading ? <DotLoader size="xs" label={null} /> : null}
          Download backup
        </button>
      </SettingsRow>
      {restoreRow}
      {restoringFromConnect ? (
        <Suspense fallback={null}>
          <ConnectRestoreDialog
            client={backupClient.connect.restore}
            onClose={() => setRestoringFromConnect(false)}
          />
        </Suspense>
      ) : null}
    </SettingsGroup>
  );
}
