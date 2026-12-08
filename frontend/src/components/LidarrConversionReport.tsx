import { useId, useRef, useState, type RefObject } from "react";
import { useMutation } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { useModalDialog } from "../hooks/useModalDialog.ts";
import { useReadOnlyFolders } from "../hooks/useLibraryFileOperation.ts";
import { useSettingsRoute } from "../navigation/settingsRoute";
import { apiFetchWithin } from "../utils/api/core.ts";
import { libraryMonitoringClient } from "../utils/api/clients/libraryMonitoring.ts";
import { readApiError } from "../utils/api/errors.ts";
import { DotLoader } from "./DotLoader";
import { ModalBackdrop } from "./ModalBackdrop";

const MOUNT_DOCS = "https://docs.aurral.org/getting-started/storage/#mount-a-read-only-folder";

function LidarrConversionFolders({
  folders,
  unreadable,
}: {
  folders: ReadonlyArray<{ path: string; sharesLibraryFolder: boolean }>;
  unreadable: ReadonlySet<string>;
}) {
  if (folders.length === 0) return null;
  return (
    <ul className="lidarr-conversion__folders">
      {folders.map((folder) => (
        <li key={folder.path}>
          <code>{folder.path}</code>
          {folder.sharesLibraryFolder ? (
            <span>
              Inside the Library folder. Remove it in Settings &gt; Library once Lidarr stops using
              it.
            </span>
          ) : null}
          {unreadable.has(folder.path) ? (
            <span>
              <span className="lidarr-conversion__warning">Aurral cannot read this folder.</span>{" "}
              Mount Lidarr&apos;s music at <code>{folder.path}</code> in Aurral, or remove it in
              Settings &gt; Library.{" "}
              <a
                className="lidarr-conversion__link"
                href={MOUNT_DOCS}
                target="_blank"
                rel="noopener noreferrer"
              >
                Storage docs
              </a>
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export default function LidarrConversionReport() {
  const report = useAuth().bootstrap?.lidarrConversion;
  const unreadable = new Set(
    useReadOnlyFolders()
      .data?.folders.filter((folder) => !folder.readable)
      .map((folder) => folder.path),
  );
  const { showError, showSuccess } = useToast();
  const settings = useSettingsRoute();
  const [closed, setClosed] = useState(false);
  const titleId = useId();
  const doneRef = useRef<HTMLButtonElement | null>(null);
  const open = Boolean(report) && !closed;

  const dismiss = useMutation({
    mutationFn: (_next: "done" | "plugins") =>
      parseResponse(libraryMonitoringClient["lidarr-conversion"].dismiss.$post()),
    onSuccess: (_result, next) => {
      setClosed(true);
      if (next === "plugins") settings.open("plugins");
    },
    onError: () => showError("Couldn't close the report. Try again."),
  });

  const setUp = useMutation({
    mutationFn: () =>
      parseResponse(
        libraryMonitoringClient["lidarr-conversion"].plugin.$post(undefined, {
          fetch: apiFetchWithin(150_000),
        }),
      ),
    onSuccess: () => {
      setClosed(true);
      showSuccess("The Lidarr plugin is on");
    },
  });
  const busy = dismiss.isPending || setUp.isPending;

  const { dialogRef } = useModalDialog({
    open,
    onClose: () => setClosed(true),
    closeDisabled: busy,
    initialFocusRef: doneRef,
  });

  if (!report || !open) return null;
  const { folders, connected } = report;
  const setUpError = setUp.error && (readApiError(setUp.error).error || "Try again.");

  return (
    <ModalBackdrop>
      <div
        ref={dialogRef}
        className="artist-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <h3 id={titleId} className="artist-modal__title">
          Aurral runs your Library now
        </h3>
        <p className="artist-modal__subcopy">
          Lidarr&apos;s folders are read-only folders. Aurral plays their music and never changes
          it. Lidarr keeps monitoring the artists it had, and Aurral monitors the ones you add.
        </p>
        <LidarrConversionFolders folders={folders} unreadable={unreadable} />
        {setUpError ? (
          <p className="artist-modal__subcopy">
            <span className="lidarr-conversion__warning">
              Couldn&apos;t set up the Lidarr plugin.
            </span>{" "}
            {setUpError}
          </p>
        ) : null}
        <LidarrConversionActions
          connected={connected}
          busy={busy}
          settingUp={setUp.isPending}
          dismissingDone={dismiss.isPending && dismiss.variables === "done"}
          doneRef={doneRef}
          onSetUp={() => setUp.mutate()}
          onAddPlugin={() => dismiss.mutate("plugins")}
          onDone={() => dismiss.mutate("done")}
        />
      </div>
    </ModalBackdrop>
  );
}

function LidarrConversionActions({
  connected,
  busy,
  settingUp,
  dismissingDone,
  doneRef,
  onSetUp,
  onAddPlugin,
  onDone,
}: {
  connected: boolean;
  busy: boolean;
  settingUp: boolean;
  dismissingDone: boolean;
  doneRef: RefObject<HTMLButtonElement | null>;
  onSetUp: () => void;
  onAddPlugin: () => void;
  onDone: () => void;
}) {
  return (
    <div className="artist-modal__actions">
      {connected ? (
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={onSetUp}>
          {settingUp ? <DotLoader size="sm" label={null} /> : null}
          Set up Lidarr plugin
        </button>
      ) : (
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={onAddPlugin}>
          Add Lidarr plugin
        </button>
      )}
      <button
        ref={doneRef}
        type="button"
        className="btn btn-primary"
        disabled={busy}
        onClick={onDone}
      >
        {dismissingDone ? <DotLoader size="sm" label={null} /> : null}
        Done
      </button>
    </div>
  );
}
