import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import {
  DESKTOP_SERVER_ADDRESS,
  type AurralDesktop,
  type DesktopInfo,
  type DesktopSettings,
  type LocalServerState,
} from "../../../../../lib/desktop.ts";
import { releaseChannel, versionLabel } from "../../../../../lib/release-version.ts";
import { ConfirmModal } from "../../../components/ConfirmModal";
import { DesktopUpdateButton } from "../../../components/DesktopUpdateButton";
import PillToggle from "../../../components/PillToggle";
import { Select } from "../../../components/Select";
import { useAuth } from "../../../contexts/AuthContext";
import { useToast } from "../../../contexts/ToastContext";
import { useDesktopUpdate } from "../../../hooks/useDesktopUpdate.ts";
import { connectStatusQueryOptions } from "../../../queryOptions.ts";
import { connectClient } from "../../../utils/api/clients/connect.ts";
import { libraryFilesClient } from "../../../utils/api/clients/libraryFiles.ts";
import { settingsClient } from "../../../utils/api/clients/settings.ts";
import { readApiError } from "../../../utils/api/errors.ts";
import { desktop, onThisComputer, openThisComputer } from "../../../utils/desktop.ts";
import { forgetActiveServer, forgetServer, onPhone, thisDevice } from "../../../utils/server.ts";
import { AddressRow } from "../components/AddressRow";
import { SettingsGroup, SettingsPage, SettingsRow, SettingsServiceRow } from "../SettingsLayout";
import { configuredStatus } from "../utils/serviceStatus";

type DesktopState = { settings: DesktopSettings; info: DesktopInfo; server: LocalServerState };

function useDesktopState(bridge: AurralDesktop) {
  const [state, setState] = useState<DesktopState | null>(null);

  useEffect(() => {
    let active = true;
    void Promise.all([
      bridge.invoke("settings:get"),
      bridge.invoke("app:info"),
      bridge.invoke("server:state"),
    ]).then(([settings, info, server]) => {
      if (active) setState({ settings, info, server });
    });
    const offServer = bridge.on("server:changed", (server) =>
      setState((current) => current && { ...current, server }),
    );
    return () => {
      active = false;
      offServer();
    };
  }, [bridge]);

  const setSettings = (settings: DesktopSettings) =>
    setState((current) => current && { ...current, settings });

  return [state, setSettings] as const;
}

function ServerOnThisComputer({
  bridge,
  state,
  onSettings,
}: {
  bridge: AurralDesktop;
  state: DesktopState;
  onSettings: (settings: DesktopSettings) => void;
}) {
  const { data: connect } = useQuery(connectStatusQueryOptions);
  const { showError } = useToast();
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const { settings, info, server } = state;
  const networkAddress = server.status === "running" ? server.networkAddress : null;

  const removeLocalServer = async () => {
    setRemoving(true);
    try {
      const [serverSettings, readOnlyFolders, connectStatus] = await Promise.all([
        parseResponse(settingsClient.$get()),
        parseResponse(libraryFilesClient.files["read-only-folders"].$get()),
        parseResponse(connectClient.$get()),
      ]);
      const preservePaths = [
        ...(serverSettings.downloadFolderPath ? [serverSettings.downloadFolderPath] : []),
        ...readOnlyFolders.folders.map((folder) => folder.path),
      ];
      if (connectStatus.enabled) {
        await parseResponse(connectClient.disable.$post({ query: { requireHubConfirm: "1" } }));
      }
      await bridge.invoke("server:teardown", { preservePaths });
      forgetActiveServer();
    } catch (error) {
      setRemoving(false);
      setConfirmRemove(false);
      const failure = readApiError(error);
      showError(failure.message || failure.error || "Couldn't remove the local server. Try again.");
    }
  };

  return (
    <SettingsGroup title="Local server">
      <SettingsRow
        label="Share on your network"
        help="Lets phones, browsers, and Subsonic apps on your network connect. Restarts the server."
        htmlFor="desktop-share"
      >
        <PillToggle
          id="desktop-share"
          checked={settings.shareOnNetwork}
          disabled={server.status === "starting"}
          aria-label="Share on your network"
          onChange={(event) =>
            void bridge
              .invoke("settings:update", { shareOnNetwork: event.target.checked })
              .then(onSettings)
          }
        />
      </SettingsRow>
      {networkAddress ? (
        <AddressRow label="Address on your network" address={networkAddress} />
      ) : null}
      <SettingsServiceRow
        to="connect"
        name="Aurral Connect"
        detail="Listen away from home"
        status={connect ? configuredStatus(connect.enabled) : null}
      />
      <SettingsRow label="Server data" help={info.dataDir}>
        {onPhone ? null : (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void bridge.invoke("server:reveal", "data")}
          >
            Show
          </button>
        )}
      </SettingsRow>
      <SettingsRow
        label={`Remove server on this ${thisDevice}`}
        help="Turns off Connect, stops the local server, and deletes its database. Your music files stay untouched."
      >
        <button
          type="button"
          className="btn btn-danger btn-sm"
          disabled={removing}
          onClick={() => setConfirmRemove(true)}
        >
          Remove
        </button>
      </SettingsRow>
      <ConfirmModal
        open={confirmRemove}
        title={`Remove server on this ${thisDevice}?`}
        body="This stops the local server, turns off Aurral Connect for it if enabled, and deletes its database and settings. Your music files stay untouched."
        confirmLabel="Remove server"
        busyLabel="Removing…"
        tone="danger"
        busy={removing}
        onCancel={() => setConfirmRemove(false)}
        onConfirm={() => void removeLocalServer()}
      />
    </SettingsGroup>
  );
}

function UpdatesGroup({
  bridge,
  settings,
  onSettings,
}: {
  bridge: AurralDesktop;
  settings: DesktopSettings;
  onSettings: (settings: DesktopSettings) => void;
}) {
  const current = useDesktopUpdate();
  if (!current) return null;
  const { version, update } = current;
  const waitingForStable =
    settings.updateChannel === "stable" && releaseChannel(version) === "nightly";

  return (
    <SettingsGroup title="Updates">
      <SettingsRow
        label="Version"
        help={`Aurral ${version}${update.status === "failed" ? ". Couldn't update here." : ""}`}
      >
        <DesktopUpdateButton
          bridge={bridge}
          update={update}
          channel={settings.updateChannel}
          availableLabel={(next) => `Update to ${versionLabel(next)}`}
          restartWhenReady={false}
        />
      </SettingsRow>
      {update.status === "off" ? null : (
        <SettingsRow
          label="Channel"
          htmlFor="desktop-channel"
          help={
            waitingForStable
              ? "You'll move to Stable at its next release."
              : "Stable gets releases. Nightly gets every change as it lands, bugs included."
          }
        >
          <Select
            id="desktop-channel"
            value={settings.updateChannel}
            disabled={["checking", "downloading", "ready"].includes(update.status)}
            onChange={(updateChannel) =>
              void bridge.invoke("settings:update", { updateChannel }).then(onSettings)
            }
            options={[
              { value: "stable", label: "Stable" },
              { value: "nightly", label: "Nightly" },
            ]}
          />
        </SettingsRow>
      )}
    </SettingsGroup>
  );
}

const runServerHelp = (closeToTray: boolean) => {
  if (onPhone) return "Turn off to only use other servers.";
  return closeToTray
    ? "Keeps running when you close the window. Quitting Aurral stops it."
    : "Closing the window or quitting Aurral stops it.";
};

function DesktopGroups({
  bridge,
  state,
  setSettings,
}: {
  bridge: AurralDesktop;
  state: DesktopState;
  setSettings: (settings: DesktopSettings) => void;
}) {
  const { hasPermission } = useAuth();
  const { settings, server } = state;
  const trayName = bridge.platform === "darwin" ? "menu bar" : "tray";
  const closeLabel = onPhone ? "Run in the background" : `Close to ${trayName}`;

  const setRunServer = async (run: boolean) => {
    if (run) {
      await bridge.invoke("server:start");
      openThisComputer();
      return;
    }
    await bridge.invoke("server:stop");
    if (onThisComputer) return forgetActiveServer();
    forgetServer(DESKTOP_SERVER_ADDRESS);
    setSettings({ ...settings, runServer: false });
  };

  return (
    <>
      <SettingsGroup title="App">
        <SettingsRow
          label={onPhone ? "Start with phone" : "Open at login"}
          help={
            onPhone
              ? "Starts the server on this phone after a restart"
              : `Starts in the ${trayName}`
          }
          htmlFor="desktop-login"
        >
          <PillToggle
            id="desktop-login"
            checked={settings.openAtLogin}
            aria-label={onPhone ? "Start with phone" : "Open at login"}
            onChange={(event) =>
              void bridge
                .invoke("settings:update", { openAtLogin: event.target.checked })
                .then(setSettings)
            }
          />
        </SettingsRow>
        {onPhone ? null : (
          <SettingsRow
            label="Discord Rich Presence"
            help="Shares the playing track while Discord is running"
            htmlFor="desktop-discord"
          >
            <PillToggle
              id="desktop-discord"
              checked={settings.discordPresence}
              aria-label="Discord Rich Presence"
              onChange={(event) =>
                void bridge
                  .invoke("settings:update", { discordPresence: event.target.checked })
                  .then(setSettings)
              }
            />
          </SettingsRow>
        )}
        <SettingsRow
          label={closeLabel}
          help={
            onPhone
              ? "Keeps the server on this phone running while you use other apps. Uses more battery."
              : "Keeps Aurral running when you close the window. Turn off to quit instead."
          }
          htmlFor="desktop-close-to-tray"
        >
          <PillToggle
            id="desktop-close-to-tray"
            checked={settings.closeToTray}
            aria-label={closeLabel}
            onChange={(event) =>
              void bridge
                .invoke("settings:update", { closeToTray: event.target.checked })
                .then(setSettings)
            }
          />
        </SettingsRow>
        <SettingsRow
          label={`Run Aurral on this ${thisDevice}`}
          help={runServerHelp(settings.closeToTray)}
          htmlFor="desktop-run"
        >
          <PillToggle
            id="desktop-run"
            checked={settings.runServer}
            disabled={server.status === "starting"}
            aria-label={`Run Aurral on this ${thisDevice}`}
            onChange={(event) => void setRunServer(event.target.checked)}
          />
        </SettingsRow>
      </SettingsGroup>
      <UpdatesGroup bridge={bridge} settings={settings} onSettings={setSettings} />
      {onThisComputer && hasPermission("accessSettings") ? (
        <ServerOnThisComputer bridge={bridge} state={state} onSettings={setSettings} />
      ) : null}
    </>
  );
}

export function DesktopSection() {
  return (
    <SettingsPage title={onPhone ? "This phone" : "Desktop"}>
      {desktop ? <DesktopPage bridge={desktop} /> : null}
    </SettingsPage>
  );
}

function DesktopPage({ bridge }: { bridge: AurralDesktop }) {
  const [state, setSettings] = useDesktopState(bridge);
  return state ? <DesktopGroups bridge={bridge} state={state} setSettings={setSettings} /> : null;
}
