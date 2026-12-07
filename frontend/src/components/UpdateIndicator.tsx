import { useEffect, useRef, useState, type RefObject } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { desktopDownloadUrl } from "../../../lib/desktop.ts";
import { releaseChannel, versionLabel } from "../../../lib/release-version.ts";
import { useToast } from "../contexts/ToastContext";
import { DesktopUpdateButton } from "./DesktopUpdateButton";
import { DotLoader } from "./DotLoader";
import { Download, ExternalLink } from "./icons";
import TooltipButton from "./TooltipButton";
import { useDesktopUpdate } from "../hooks/useDesktopUpdate.ts";
import { queryKeys } from "../queryClient.ts";
import { managedSlskdInstallClient } from "../utils/api/clients/downloadClientSettings.ts";
import { updatesClient } from "../utils/api/clients/updates.ts";
import { readApiError } from "../utils/api/errors.ts";
import { desktop, onThisComputer } from "../utils/desktop.ts";

type UpdateSummary = {
  channel: string;
  current: string;
  latest: string;
  url: string;
  notes: string[];
};

type SlskdUpdateSummary = {
  current: string;
  latest: string;
  url: string;
};

function resolveAppUpdate(
  app: ReturnType<typeof useDesktopUpdate>,
  serverUpdate: UpdateSummary | null,
) {
  const appLatest = app && "version" in app.update ? app.update.version : null;
  const appChannel: "nightly" | "stable" =
    appLatest && releaseChannel(appLatest) === "nightly" ? "nightly" : "stable";
  if (!app || !appLatest) return { appChannel, appUpdate: null };
  const sameRelease = serverUpdate?.latest === versionLabel(appLatest);
  return {
    appChannel,
    appUpdate: {
      channel: appChannel,
      current: versionLabel(app.version),
      latest: versionLabel(appLatest),
      url: sameRelease ? serverUpdate.url : desktopDownloadUrl(appChannel),
      notes: sameRelease ? serverUpdate.notes : [],
    },
  };
}

function AppUpdateSection({
  updateInfo,
  app,
  appChannel,
  hasAppUpdate,
}: {
  updateInfo: UpdateSummary;
  app: ReturnType<typeof useDesktopUpdate>;
  appChannel: "stable" | "nightly";
  hasAppUpdate: boolean;
}) {
  return (
    <>
      <div>
        <p className="app-update-indicator__title">Update available</p>
        <p className="app-update-indicator__version">
          {updateInfo.current} <span aria-hidden="true">→</span> {updateInfo.latest}
        </p>
      </div>

      <div className="app-update-indicator__preview">
        <p className="app-update-indicator__preview-title">What&apos;s changed</p>
        {updateInfo.notes.length > 0 ? (
          <ul className="app-update-indicator__notes">
            {updateInfo.notes.map((note, index) => (
              <li key={`${note}-${index}`}>{note}</li>
            ))}
          </ul>
        ) : (
          <p className="app-update-indicator__empty">Release notes are available on GitHub.</p>
        )}
      </div>

      <div className="app-update-indicator__actions">
        {desktop && app && hasAppUpdate ? (
          <DesktopUpdateButton
            bridge={desktop}
            update={app.update}
            channel={appChannel}
            availableLabel={() => "Update and restart"}
            restartWhenReady
          />
        ) : null}
        <a
          href={updateInfo.url}
          target="_blank"
          rel="noreferrer"
          className={`btn btn-sm ${hasAppUpdate ? "btn-secondary" : "btn-primary"}`}
        >
          View {updateInfo.channel === "nightly" ? "changes" : "release"}
          <ExternalLink aria-hidden="true" />
        </a>
      </div>
    </>
  );
}

function SlskdUpdateSection({
  slskdUpdate,
  hasPrimaryUpdate,
  updatingSlskd,
  onUpdateSlskd,
}: {
  slskdUpdate: SlskdUpdateSummary;
  hasPrimaryUpdate: boolean;
  updatingSlskd: boolean;
  onUpdateSlskd: () => void;
}) {
  return (
    <>
      <div>
        <p className="app-update-indicator__title">slskd update available</p>
        <p className="app-update-indicator__version">
          {slskdUpdate.current} <span aria-hidden="true">→</span> {slskdUpdate.latest}
        </p>
      </div>

      <div className="app-update-indicator__actions">
        <button
          type="button"
          className={`btn btn-sm ${hasPrimaryUpdate ? "btn-secondary" : "btn-primary"}`}
          disabled={updatingSlskd}
          onClick={onUpdateSlskd}
        >
          {updatingSlskd ? <DotLoader size="xs" label={null} /> : null}
          {updatingSlskd ? "Updating…" : "Update slskd"}
        </button>
        <a
          href={slskdUpdate.url}
          target="_blank"
          rel="noreferrer"
          className="btn btn-sm btn-secondary"
        >
          View release
          <ExternalLink aria-hidden="true" />
        </a>
      </div>
    </>
  );
}

function useUpdateMenuClose(
  menuOpen: boolean,
  setMenuOpen: (open: boolean) => void,
  indicatorRef: RefObject<HTMLDivElement | null>,
  triggerRef: RefObject<HTMLButtonElement | null>,
) {
  useEffect(() => {
    if (!menuOpen) return undefined;
    const handlePointerDown = (event: MouseEvent) => {
      if (!(event.target instanceof Node) || !indicatorRef.current?.contains(event.target)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [indicatorRef, menuOpen, setMenuOpen, triggerRef]);
}

function useAvailableUpdates(visible: boolean) {
  const { data } = useQuery({
    queryKey: ["updates"],
    queryFn: ({ signal }) => parseResponse(updatesClient.$get({}, { init: { signal } })),
    enabled: visible,
    refetchInterval: 15 * 60 * 1000,
    staleTime: 5 * 60 * 1000,
  });
  const serverUpdate = visible ? (data?.update ?? null) : null;
  const slskdUpdate = visible ? (data?.slskdUpdate ?? null) : null;
  const app = useDesktopUpdate();
  const { appChannel, appUpdate } = resolveAppUpdate(app, serverUpdate);
  const updateInfo = appUpdate ?? (onThisComputer ? null : serverUpdate);
  return { app, appChannel, appUpdate, updateInfo, slskdUpdate };
}

const UpdateIndicator = ({ visible = true }: { visible?: boolean }) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const [updatingSlskd, setUpdatingSlskd] = useState(false);
  const indicatorRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const queryClient = useQueryClient();
  const { showSuccess, showError } = useToast();
  const { app, appChannel, appUpdate, updateInfo, slskdUpdate } = useAvailableUpdates(visible);
  useUpdateMenuClose(menuOpen, setMenuOpen, indicatorRef, triggerRef);

  if (!updateInfo && !slskdUpdate) return null;

  const updateLabel = updateInfo
    ? `Update available: ${updateInfo.latest}`
    : `slskd update available: ${slskdUpdate?.latest}`;

  const handleUpdateSlskd = async () => {
    setUpdatingSlskd(true);
    try {
      const nextStatus = await parseResponse(managedSlskdInstallClient.update.$post());
      queryClient.setQueryData(queryKeys.managedSlskd, nextStatus);
      await queryClient.invalidateQueries({ queryKey: ["updates"] });
      showSuccess(
        nextStatus.version ? `Updated slskd to ${nextStatus.version}.` : "Managed slskd updated.",
      );
      if (!updateInfo) setMenuOpen(false);
    } catch (error) {
      const failure = readApiError(error);
      showError(failure.message || failure.error || "Could not update slskd.");
    } finally {
      setUpdatingSlskd(false);
    }
  };

  return (
    <div ref={indicatorRef} className="app-update-indicator">
      <TooltipButton
        ref={triggerRef}
        label={updateLabel}
        className={`app-header-link app-update-indicator__trigger is-available${menuOpen ? " is-open" : ""}`}
        onClick={() => setMenuOpen((open) => !open)}
        aria-haspopup="dialog"
        aria-expanded={menuOpen}
      >
        <Download aria-hidden="true" />
      </TooltipButton>

      {menuOpen && (
        <div className="app-update-indicator__popover" role="dialog" aria-label="Update preview">
          {updateInfo ? (
            <AppUpdateSection
              updateInfo={updateInfo}
              app={app}
              appChannel={appChannel}
              hasAppUpdate={Boolean(appUpdate)}
            />
          ) : null}

          {slskdUpdate ? (
            <SlskdUpdateSection
              slskdUpdate={slskdUpdate}
              hasPrimaryUpdate={Boolean(updateInfo)}
              updatingSlskd={updatingSlskd}
              onUpdateSlskd={handleUpdateSlskd}
            />
          ) : null}
        </div>
      )}
    </div>
  );
};

export default UpdateIndicator;
