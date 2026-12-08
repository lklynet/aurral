import { useEffect, useRef, useState, type RefObject } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import {
  DESKTOP_RELEASES,
  desktopDownloadUrl,
  desktopReleaseUrl,
  type DesktopUpdateReleaseNote,
} from "../../../lib/desktop.ts";
import {
  parseNightlyVersion,
  releaseChannel,
  releaseDateFromVersion,
  versionLabel,
} from "../../../lib/release-version.ts";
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

type ServerUpdateSummary = {
  channel: string;
  current: string;
  latest: string;
  url: string;
  notes: string[];
};

type UpdateSummary = {
  channel: string;
  current: string;
  latest: string;
  releasedAt?: string;
  url: string;
  releaseNotes: DesktopUpdateReleaseNote[];
  omittedReleaseCount: number;
};

type SlskdUpdateSummary = {
  current: string;
  latest: string;
  url: string;
};

function formatReleaseAge(releasedAt: string | undefined) {
  if (!releasedAt) return null;
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(releasedAt);
  if (day) {
    const now = new Date();
    const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const days = Math.round(
      (today - Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]))) / 86_400_000,
    );
    return days <= 0 ? "today" : `${days}d ago`;
  }
  const timestamp = Date.parse(releasedAt);
  if (!Number.isFinite(timestamp)) return null;
  const mins = Math.max(0, Math.round((Date.now() - timestamp) / 60_000));
  if (mins < 60) return mins <= 1 ? "just now" : `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function toUpdateSummary(serverUpdate: ServerUpdateSummary): UpdateSummary {
  const releasedAt = releaseDateFromVersion(serverUpdate.latest);
  return {
    channel: serverUpdate.channel,
    current: serverUpdate.current,
    latest: serverUpdate.latest,
    ...(releasedAt && { releasedAt }),
    url: serverUpdate.url,
    releaseNotes:
      serverUpdate.notes.length > 0
        ? [
            {
              version: serverUpdate.latest,
              items: serverUpdate.notes,
              totalItems: serverUpdate.notes.length,
              ...(releasedAt && { releasedAt }),
            },
          ]
        : [],
    omittedReleaseCount: 0,
  };
}

function resolveDesktopReleaseNotes(
  desktopNotes: DesktopUpdateReleaseNote[],
  latestLabel: string,
  serverUpdate: ServerUpdateSummary | null,
): DesktopUpdateReleaseNote[] {
  if (desktopNotes.length > 0) return desktopNotes;
  if (serverUpdate?.latest === latestLabel && serverUpdate.notes.length > 0) {
    return [
      {
        version: latestLabel,
        items: serverUpdate.notes,
        totalItems: serverUpdate.notes.length,
      },
    ];
  }
  return [];
}

function resolveDesktopReleaseUrl(
  appLatest: string,
  appChannel: "nightly" | "stable",
  latestLabel: string,
  serverUpdate: ServerUpdateSummary | null,
) {
  if (!parseNightlyVersion(appLatest)?.sha) return desktopReleaseUrl(appLatest);
  if (serverUpdate?.latest === latestLabel) return serverUpdate.url;
  return desktopDownloadUrl(appChannel);
}

function resolveAppUpdate(
  app: ReturnType<typeof useDesktopUpdate>,
  serverUpdate: ServerUpdateSummary | null,
): { appChannel: "nightly" | "stable"; appUpdate: UpdateSummary | null } {
  const appLatest = app && "version" in app.update ? app.update.version : null;
  const appChannel: "nightly" | "stable" =
    appLatest && releaseChannel(appLatest) === "nightly" ? "nightly" : "stable";
  if (!app || !appLatest) return { appChannel, appUpdate: null };
  const desktopNotes = "releaseNotes" in app.update ? app.update.releaseNotes : [];
  const omittedReleaseCount =
    "omittedReleaseCount" in app.update ? app.update.omittedReleaseCount : 0;
  const latestLabel = versionLabel(appLatest);
  const releaseNotes = resolveDesktopReleaseNotes(desktopNotes, latestLabel, serverUpdate);
  const releasedAt =
    releaseNotes.find((entry) => entry.version === appLatest || entry.version === latestLabel)
      ?.releasedAt ?? releaseDateFromVersion(appLatest);
  return {
    appChannel,
    appUpdate: {
      channel: appChannel,
      current: versionLabel(app.version),
      latest: latestLabel,
      ...(releasedAt && { releasedAt }),
      url: resolveDesktopReleaseUrl(appLatest, appChannel, latestLabel, serverUpdate),
      releaseNotes,
      omittedReleaseCount,
    },
  };
}

function renderNoteItem(note: string) {
  const highlight = /^\*\*([^*]+)\*\*\s+(.+)$/.exec(note);
  if (!highlight) return note;
  return (
    <>
      <strong>{highlight[1]}</strong> {highlight[2]}
    </>
  );
}

function releaseLinkLabel(group: DesktopUpdateReleaseNote) {
  if (group.stats) return group.stats;
  const omitted = Math.max(0, group.totalItems - group.items.length);
  if (omitted === 0) return null;
  return omitted === 1 ? "1 more change on GitHub" : `${omitted} more changes on GitHub`;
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
  const latestAge = formatReleaseAge(updateInfo.releasedAt);
  const multipleReleases = updateInfo.releaseNotes.length > 1;
  return (
    <>
      <div>
        <p className="app-update-indicator__title">Update available</p>
        <p className="app-update-indicator__version">
          {updateInfo.current} <span aria-hidden="true">→</span> {updateInfo.latest}
          {latestAge ? ` · ${latestAge}` : ""}
        </p>
      </div>

      <div className="app-update-indicator__preview">
        <p className="app-update-indicator__preview-title">What&apos;s changed</p>
        {updateInfo.releaseNotes.length > 0 ? (
          <div className="app-update-indicator__groups">
            {updateInfo.releaseNotes.map((group) => {
              const groupAge = formatReleaseAge(group.releasedAt);
              const linkLabel = releaseLinkLabel(group);
              const groupUrl = parseNightlyVersion(group.version)?.sha
                ? updateInfo.url
                : desktopReleaseUrl(group.version);
              return (
                <section key={group.version} className="app-update-indicator__group">
                  {multipleReleases ? (
                    <p className="app-update-indicator__group-title">
                      {versionLabel(group.version)}
                      {groupAge ? ` · ${groupAge}` : ""}
                    </p>
                  ) : null}
                  {group.intro ? (
                    <p className="app-update-indicator__intro">{group.intro}</p>
                  ) : null}
                  {group.items.length > 0 ? (
                    <ul className="app-update-indicator__notes">
                      {group.items.map((note, index) => (
                        <li key={`${note}-${index}`}>{renderNoteItem(note)}</li>
                      ))}
                    </ul>
                  ) : null}
                  {group.footer ? (
                    <p className="app-update-indicator__footer">{group.footer}</p>
                  ) : null}
                  {linkLabel ? (
                    <a
                      href={groupUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="app-update-indicator__more"
                    >
                      {linkLabel}
                      <ExternalLink aria-hidden="true" />
                    </a>
                  ) : null}
                </section>
              );
            })}
            {updateInfo.omittedReleaseCount > 0 ? (
              <a
                href={DESKTOP_RELEASES}
                target="_blank"
                rel="noreferrer"
                className="app-update-indicator__more"
              >
                {updateInfo.omittedReleaseCount === 1
                  ? "1 older release on GitHub"
                  : `${updateInfo.omittedReleaseCount} older releases on GitHub`}
                <ExternalLink aria-hidden="true" />
              </a>
            ) : null}
          </div>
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
  const updateInfo =
    appUpdate ?? (!onThisComputer && serverUpdate ? toUpdateSummary(serverUpdate) : null);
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
