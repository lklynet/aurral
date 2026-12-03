import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { ConfirmModal } from "../../../../components/ConfirmModal";
import { DotLoader } from "../../../../components/DotLoader";
import PillToggle from "../../../../components/PillToggle";
import { queryKeys } from "../../../../queryClient.ts";
import {
  downloadClientSettingsClient,
  managedSlskdInstallClient,
} from "../../../../utils/api/clients/downloadClientSettings.ts";
import { readApiError } from "../../../../utils/api/errors.ts";
import { useSettingsRoute } from "../../../../navigation/settingsRoute";
import { useServerSettings } from "../../SettingsProviders";
import {
  SettingsActions,
  SettingsAdvancedGroup,
  SettingsGroup,
  SettingsNote,
  SettingsPage,
  SettingsRow,
} from "../../SettingsLayout";
import { SettingsInput } from "../../components/SettingsField";
import {
  DownloadClientDetail,
  clientConfig,
  isClientEnabled,
  type DownloadClientDefinition,
} from "./DownloadClients";

export type ManagedSlskdStatus = InferResponseType<
  typeof downloadClientSettingsClient.slskd.managed.$get,
  200
>;

export function useManagedSlskd({
  poll = false,
  desiredEnabled,
}: {
  poll?: boolean;
  desiredEnabled?: boolean;
} = {}) {
  return useQuery({
    queryKey: queryKeys.managedSlskd,
    queryFn: () => parseResponse(downloadClientSettingsClient.slskd.managed.$get()),
    refetchInterval: (query) => {
      if (!poll) return false;
      const data = query.state.data;
      if (!data?.supported) return false;
      if (
        desiredEnabled !== undefined &&
        data.mode === "managed" &&
        data.enabled !== desiredEnabled
      ) {
        return 1000;
      }
      if (
        data.status === "installing" ||
        data.status === "starting" ||
        data.scanningShares ||
        (data.status === "running" && !data.loggedIn)
      ) {
        return 3000;
      }
      if (data.mode === "managed" && data.enabled) {
        return 10000;
      }
      return false;
    },
  });
}

export function ManagedSlskdPrompt({
  onlyYtdlp,
  slskdEnabled,
}: {
  onlyYtdlp: boolean;
  slskdEnabled: boolean;
}) {
  const { data: managed } = useManagedSlskd();
  const queryClient = useQueryClient();
  const route = useSettingsRoute();
  const [dismissing, setDismissing] = useState(false);

  if (!managed?.supported || managed.promptDismissed || slskdEnabled || !onlyYtdlp) {
    return null;
  }

  const dismiss = async () => {
    setDismissing(true);
    try {
      await parseResponse(downloadClientSettingsClient.slskd.managed["dismiss-prompt"].$post());
      queryClient.setQueryData<ManagedSlskdStatus>(queryKeys.managedSlskd, (current) =>
        current ? { ...current, promptDismissed: true } : current,
      );
    } finally {
      setDismissing(false);
    }
  };

  return (
    <SettingsGroup>
      <SettingsRow
        label="Want lossless downloads?"
        help="Aurral can install and run slskd on this computer using your Soulseek account."
      >
        <div className="downloads-slskd-prompt-actions">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={dismissing}
            onClick={dismiss}
          >
            Dismiss
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => route.open("downloads/slskd")}
          >
            Set up slskd
          </button>
        </div>
      </SettingsRow>
    </SettingsGroup>
  );
}

function statusDisplay(managed: ManagedSlskdStatus) {
  const versionSuffix = managed.version ? ` (${managed.version})` : "";
  if (managed.status === "error") {
    return { label: "Error", tone: "error" as const };
  }
  if (managed.status === "installing") {
    return { label: "Installing…", tone: "muted" as const };
  }
  if (managed.status === "starting") {
    return { label: "Starting…", tone: "muted" as const };
  }
  if (managed.status === "running") {
    if (managed.connected && managed.loggedIn) {
      return { label: `Connected${versionSuffix}`, tone: "ok" as const };
    }
    return { label: `Connecting to Soulseek…${versionSuffix}`, tone: "warning" as const };
  }
  return { label: "Stopped", tone: "muted" as const };
}

function sharedLibraryLabel(managed: ManagedSlskdStatus) {
  if (managed.status !== "running") return { text: "Not running", warn: false };
  if (managed.scanningShares) return { text: "Scanning…", warn: false };
  if (managed.sharedFiles === null) return { text: "Checking…", warn: false };
  if (managed.sharedFiles === 0) return { text: "0 files shared", warn: true };
  const fileWord = managed.sharedFiles === 1 ? "file" : "files";
  if (managed.sharedFolders && managed.sharedFolders > 0) {
    const folderWord = managed.sharedFolders === 1 ? "folder" : "folders";
    return {
      text: `${managed.sharedFiles.toLocaleString()} ${fileWord} in ${managed.sharedFolders} ${folderWord}`,
      warn: false,
    };
  }
  return { text: `${managed.sharedFiles.toLocaleString()} ${fileWord}`, warn: false };
}

export function SlskdDetail({ definition }: { definition: DownloadClientDefinition }) {
  const { settings, updateSettings, fetchSettings, showSuccess, showError, showInfo } =
    useServerSettings();
  const queryClient = useQueryClient();
  const config = clientConfig(settings, definition);
  const enabled = isClientEnabled(definition, config);
  const { data: managed, isPending } = useManagedSlskd({ poll: true, desiredEnabled: enabled });
  const [manualOverride, setManualOverride] = useState<boolean | null>(null);
  const [editingAccount, setEditingAccount] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);
  const [rescanning, setRescanning] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testStatus, setTestStatus] = useState<
    { tone: "success" | "error"; message: string } | { tone: "warning"; message: string } | null
  >(null);
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  const [uninstalling, setUninstalling] = useState(false);
  const [uninstallError, setUninstallError] = useState<string | null>(null);
  const [switchingManual, setSwitchingManual] = useState(false);
  const [updatingSlskd, setUpdatingSlskd] = useState(false);

  if (isPending) {
    return (
      <SettingsPage title={definition.label} back="Downloads">
        <p className="settings-loading">
          <DotLoader size="xs" label={null} /> Loading…
        </p>
      </SettingsPage>
    );
  }

  if (!managed?.supported) {
    return <DownloadClientDetail definition={definition} />;
  }

  const isManagedConfigured =
    managed.mode === "managed" &&
    Boolean(managed.username) &&
    (managed.installed ||
      managed.status === "running" ||
      managed.status === "starting" ||
      managed.status === "installing");
  const isExternalConfigured =
    managed.mode === "external" && Boolean(String(config.url || "").trim());
  const showManual =
    manualOverride === true ||
    (manualOverride === null && !isManagedConfigured && isExternalConfigured);

  const refreshSettings = async () => {
    await Promise.all([
      fetchSettings(),
      queryClient.invalidateQueries({ queryKey: queryKeys.managedSlskd }),
    ]);
  };

  if (showManual) {
    return (
      <DownloadClientDetail
        definition={definition}
        footer={
          <button
            type="button"
            className="downloads-slskd-switch"
            onClick={() => setManualOverride(false)}
          >
            Want Aurral to manage slskd instead? Set up automatically
          </button>
        }
      />
    );
  }

  const updateSlskd = (patch: Record<string, unknown>) => {
    setTestStatus(null);
    updateSettings({
      ...settings,
      integrations: {
        ...settings.integrations,
        [definition.key]: { ...config, ...patch },
      },
    });
  };

  if (!isManagedConfigured || editingAccount) {
    const isUpdating = isManagedConfigured && editingAccount;
    const handleInstall = async (event: FormEvent) => {
      event.preventDefault();
      setInstallError(null);
      setInstalling(true);
      try {
        const nextStatus = await parseResponse(
          downloadClientSettingsClient.slskd.managed.setup.$post({
            json: { username, password, updateOnly: isUpdating },
          }),
        );
        queryClient.setQueryData(queryKeys.managedSlskd, nextStatus);
        await refreshSettings();
        setPassword("");
        setEditingAccount(false);
        if (isUpdating && !nextStatus.enabled) {
          showSuccess("Soulseek login updated.");
        } else if (nextStatus.connected && nextStatus.loggedIn) {
          showSuccess(isUpdating ? "Soulseek login updated." : "slskd installed and connected.");
        } else {
          showInfo(
            "slskd started, waiting for Soulseek login. Check your username and password if it stays disconnected.",
          );
        }
      } catch (error) {
        const failure = readApiError(error);
        const message = failure.message || failure.error || "Could not install slskd.";
        setInstallError(message);
        showError(message);
      } finally {
        setInstalling(false);
      }
    };

    return (
      <SettingsPage title={definition.label} back="Downloads">
        <form onSubmit={handleInstall}>
          <SettingsGroup
            note={
              isUpdating
                ? enabled
                  ? "Enter your Soulseek username and password. slskd restarts with the new login."
                  : "Enter your Soulseek username and password. slskd stays off until you enable it."
                : "Aurral installs official slskd and shares your Library folder automatically. Enter a Soulseek login or pick a new username and password."
            }
          >
            <SettingsRow label="Username" htmlFor="managed-slskd-username">
              <SettingsInput
                id="managed-slskd-username"
                placeholder="username"
                autoComplete="username"
                required
                disabled={installing}
                value={username}
                onChange={(event) => {
                  setInstallError(null);
                  setUsername(event.target.value);
                }}
              />
            </SettingsRow>
            <SettingsRow label="Password" htmlFor="managed-slskd-password">
              <SettingsInput
                id="managed-slskd-password"
                type="password"
                placeholder="password"
                autoComplete="new-password"
                required
                disabled={installing}
                value={password}
                onChange={(event) => {
                  setInstallError(null);
                  setPassword(event.target.value);
                }}
              />
            </SettingsRow>
            <SettingsActions
              status={installError ? { tone: "error", message: installError } : null}
            >
              <button type="submit" className="btn btn-primary btn-sm" disabled={installing}>
                {installing ? <DotLoader size="xs" label={null} /> : null}
                {installing
                  ? isUpdating
                    ? enabled
                      ? "Reconnecting…"
                      : "Saving…"
                    : "Installing slskd…"
                  : isUpdating
                    ? enabled
                      ? "Save and reconnect"
                      : "Save login"
                    : "Install and connect"}
              </button>
              {isUpdating ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={installing}
                  onClick={() => {
                    setEditingAccount(false);
                    setInstallError(null);
                    setPassword("");
                  }}
                >
                  Cancel
                </button>
              ) : null}
            </SettingsActions>
          </SettingsGroup>
        </form>
        {!isUpdating ? (
          <button
            type="button"
            className="downloads-slskd-switch"
            disabled={installing}
            onClick={() => setManualOverride(true)}
          >
            Already running slskd? Connect manually
          </button>
        ) : null}
      </SettingsPage>
    );
  }

  const status = statusDisplay(managed);
  const shared = sharedLibraryLabel(managed);
  const showEmptyShareWarning =
    managed.status === "running" &&
    managed.sharedFiles === 0 &&
    managed.skippedFiles === 0 &&
    !managed.scanningShares;

  const handleToggleEnabled = (nextEnabled: boolean) => {
    updateSlskd({ enabled: nextEnabled });
  };

  const handleUpdateSlskd = async () => {
    setUpdatingSlskd(true);
    try {
      const nextStatus = await parseResponse(managedSlskdInstallClient.update.$post());
      queryClient.setQueryData(queryKeys.managedSlskd, nextStatus);
      await Promise.all([
        refreshSettings(),
        queryClient.invalidateQueries({ queryKey: ["updates"] }),
      ]);
      showSuccess(
        nextStatus.version ? `Updated slskd to ${nextStatus.version}.` : "Managed slskd updated.",
      );
    } catch (error) {
      const failure = readApiError(error);
      showError(failure.message || failure.error || "Could not update slskd.");
    } finally {
      setUpdatingSlskd(false);
    }
  };

  const handleRescan = async () => {
    setRescanning(true);
    try {
      const nextStatus = await parseResponse(
        downloadClientSettingsClient.slskd.managed.rescan.$post(),
      );
      queryClient.setQueryData(queryKeys.managedSlskd, nextStatus);
      showInfo("Share rescan started.");
    } catch (error) {
      const failure = readApiError(error);
      showError(failure.message || failure.error || "Could not start share rescan.");
    } finally {
      setRescanning(false);
    }
  };

  const handleTest = async () => {
    setTestStatus(null);
    setTesting(true);
    try {
      const result = await parseResponse(downloadClientSettingsClient.slskd.test.$post());
      if (!(result.success || result.ok)) {
        const message = result.message || "slskd connection failed.";
        setTestStatus({ tone: "error", message });
        showError(message);
      } else if (
        result.warning ||
        ("soulseekConnected" in result && result.soulseekConnected === false)
      ) {
        const message = result.message || "slskd is running, but not connected to Soulseek yet.";
        setTestStatus({ tone: "warning", message });
        showInfo(message);
      } else {
        setTestStatus({ tone: "success", message: "Connected." });
        showSuccess(result.message || "slskd connection OK");
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.managedSlskd });
    } catch (error) {
      const failure = readApiError(error);
      const message = failure.message || failure.error || "slskd connection failed.";
      setTestStatus({ tone: "error", message });
      showError(message);
    } finally {
      setTesting(false);
    }
  };

  const handleUninstall = async () => {
    setUninstalling(true);
    setUninstallError(null);
    try {
      const nextStatus = await parseResponse(
        downloadClientSettingsClient.slskd.managed.uninstall.$post(),
      );
      queryClient.setQueryData(queryKeys.managedSlskd, nextStatus);
      await refreshSettings();
      setConfirmUninstall(false);
      setUsername("");
      setPassword("");
      showSuccess("Managed slskd uninstalled.");
    } catch (error) {
      const failure = readApiError(error);
      setUninstallError(failure.message || failure.error || "Could not uninstall slskd.");
    } finally {
      setUninstalling(false);
    }
  };

  const handleSwitchManual = async () => {
    setSwitchingManual(true);
    try {
      const nextStatus = await parseResponse(
        downloadClientSettingsClient.slskd.managed["switch-manual"].$post(),
      );
      queryClient.setQueryData(queryKeys.managedSlskd, nextStatus);
      await refreshSettings();
      setManualOverride(true);
      showInfo("Switched to manual slskd configuration.");
    } catch (error) {
      const failure = readApiError(error);
      showError(failure.message || failure.error || "Could not switch to manual setup.");
    } finally {
      setSwitchingManual(false);
    }
  };

  return (
    <SettingsPage title={definition.label} back="Downloads">
      <SettingsGroup>
        <SettingsRow label="Enable slskd" htmlFor="managed-slskd-enabled">
          <PillToggle
            id="managed-slskd-enabled"
            checked={enabled}
            aria-label="Enable slskd"
            onChange={(event) => handleToggleEnabled(event.target.checked)}
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup
        title="Managed slskd"
        actions={
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={rescanning || managed.status !== "running" || managed.scanningShares}
            onClick={handleRescan}
          >
            {rescanning || managed.scanningShares ? "Scanning…" : "Rescan shares"}
          </button>
        }
      >
        <SettingsRow label="Status">
          <span
            className={`downloads-slskd-status${status.tone !== "ok" ? ` downloads-slskd-status--${status.tone}` : ""}`}
          >
            <span
              className={`downloads-slskd-dot${status.tone !== "ok" ? ` downloads-slskd-dot--${status.tone}` : ""}`}
              aria-hidden="true"
            />
            {status.label}
          </span>
        </SettingsRow>
        <SettingsRow label="Account">
          <span className="downloads-slskd-mono">{managed.username || "Not set"}</span>
        </SettingsRow>
        <SettingsRow label="Shared library">
          <span
            className={`downloads-slskd-status${shared.warn ? " downloads-slskd-status--warning" : ""}`}
          >
            {shared.text}
          </span>
        </SettingsRow>
        {showEmptyShareWarning ? (
          <SettingsNote tone="warning">
            Your Library is empty. Some Soulseek peers block accounts with 0 shared files until
            music lands.
          </SettingsNote>
        ) : null}
        {managed.skippedFiles > 0 ? (
          <SettingsNote tone="warning">
            {managed.skippedFiles.toLocaleString()} Library{" "}
            {managed.skippedFiles === 1 ? "file" : "files"} on another drive or unsupported
            filesystem could not be shared.
          </SettingsNote>
        ) : null}
        {managed.error ? <SettingsNote tone="error">{managed.error}</SettingsNote> : null}
        {testStatus?.tone === "warning" ? (
          <SettingsNote tone="warning">{testStatus.message}</SettingsNote>
        ) : null}
        <SettingsActions status={testStatus?.tone === "warning" ? null : testStatus}>
          {managed.updateAvailable && managed.latestVersion ? (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={updatingSlskd || uninstalling}
              onClick={handleUpdateSlskd}
            >
              {updatingSlskd ? <DotLoader size="xs" label={null} /> : null}
              {updatingSlskd ? "Updating…" : `Update to ${managed.latestVersion}`}
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={testing || updatingSlskd || managed.status !== "running"}
            onClick={handleTest}
          >
            {testing ? <DotLoader size="xs" label={null} /> : null}
            {testing ? "Testing…" : "Test connection"}
          </button>
          {managed.status === "running" && !managed.loggedIn ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                setUsername(managed.username);
                setPassword("");
                setInstallError(null);
                setEditingAccount(true);
              }}
            >
              Update login
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-ghost-danger btn-sm"
            disabled={uninstalling}
            onClick={() => {
              setUninstallError(null);
              setConfirmUninstall(true);
            }}
          >
            Uninstall slskd
          </button>
        </SettingsActions>
      </SettingsGroup>

      <SettingsAdvancedGroup>
        <SettingsRow label="Soulseek login" help="Change the account managed slskd signs in with.">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              setUsername(managed.username);
              setPassword("");
              setInstallError(null);
              setEditingAccount(true);
            }}
          >
            Update login
          </button>
        </SettingsRow>
        <SettingsRow label="Track priority" htmlFor="managed-slskd-priority">
          <SettingsInput
            id="managed-slskd-priority"
            type="number"
            min={1}
            max={1000}
            value={String(config.priority ?? definition.defaults?.priority ?? 10)}
            onChange={(event) => {
              const next = event.target.value;
              updateSlskd({ priority: next === "" ? 10 : Number(next) });
            }}
          />
        </SettingsRow>
        <SettingsRow
          label="Album priority"
          htmlFor="managed-slskd-album-priority"
          help="Empty uses track priority."
        >
          <SettingsInput
            id="managed-slskd-album-priority"
            type="number"
            min={1}
            max={1000}
            value={String(config.albumPriority ?? "")}
            onChange={(event) => {
              const next = event.target.value;
              updateSlskd({ albumPriority: next === "" ? null : Number(next) });
            }}
          />
        </SettingsRow>
        <SettingsRow
          label="Connection mode"
          help="Stop the managed process and connect to your own slskd server instead."
        >
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={switchingManual}
            onClick={handleSwitchManual}
          >
            {switchingManual ? "Switching…" : "Switch to manual"}
          </button>
        </SettingsRow>
      </SettingsAdvancedGroup>

      <ConfirmModal
        open={confirmUninstall}
        title="Uninstall managed slskd?"
        body="This stops slskd, removes its downloaded binary and app data, and disconnects your Soulseek account from Aurral. Your Library files stay untouched."
        confirmLabel="Uninstall"
        busyLabel="Uninstalling…"
        busy={uninstalling}
        error={uninstallError}
        onCancel={() => setConfirmUninstall(false)}
        onConfirm={handleUninstall}
      />
    </SettingsPage>
  );
}
