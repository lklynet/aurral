import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { ConfirmModal } from "../../../../components/ConfirmModal";
import { DotLoader } from "../../../../components/DotLoader";
import PillToggle from "../../../../components/PillToggle";
import { useAuth } from "../../../../contexts/AuthContext";
import { queryKeys } from "../../../../queryClient.ts";
import {
  downloadClientSettingsClient,
  managedSlskdInstallClient,
} from "../../../../utils/api/clients/downloadClientSettings.ts";
import { getApiErrorMessage, readApiError } from "../../../../utils/api/errors.ts";
import { useServerSettings } from "../../SettingsProviders";
import {
  SettingsActions,
  SettingsAdvancedGroup,
  SettingsGroup,
  SettingsNote,
  SettingsPage,
  SettingsRow,
} from "../../SettingsLayout";
import { AddressRow } from "../../components/AddressRow";
import { ApiKeyControls } from "../../components/ApiKeyRow";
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

function isManagedSlskdTransitioning(data: ManagedSlskdStatus) {
  if (data.status === "installing" || data.status === "starting" || data.scanningShares) {
    return true;
  }
  return data.status === "running" && !data.loggedIn;
}

function resolveManagedSlskdPollInterval(
  data: ManagedSlskdStatus | undefined,
  desiredEnabled: boolean,
) {
  if (!data?.supported) return false;
  if (data.mode === "managed" && data.enabled !== desiredEnabled) {
    return 1000;
  }
  if (isManagedSlskdTransitioning(data)) return 3000;
  if (data.mode === "managed" && data.enabled) return 10000;
  return false;
}

function useManagedSlskd(desiredEnabled: boolean) {
  return useQuery({
    queryKey: queryKeys.managedSlskd,
    queryFn: () => parseResponse(downloadClientSettingsClient.slskd.managed.$get()),
    refetchInterval: (query) => resolveManagedSlskdPollInterval(query.state.data, desiredEnabled),
  });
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

type SlskdTestStatus =
  | { tone: "success" | "error"; message: string }
  | { tone: "warning"; message: string }
  | null;

function shouldShowManualSlskd(
  manualOverride: boolean | null,
  isManagedConfigured: boolean,
  managed: ManagedSlskdStatus,
  config: Record<string, unknown>,
) {
  if (manualOverride !== null) return manualOverride;
  if (isManagedConfigured) return false;
  return managed.mode === "external" && Boolean(String(config.url || "").trim());
}

function isManagedSlskdConfigured(managed: ManagedSlskdStatus) {
  if (managed.mode !== "managed" || !managed.username) return false;
  return (
    managed.installed ||
    managed.status === "running" ||
    managed.status === "starting" ||
    managed.status === "installing"
  );
}

function managedSetupNote(isUpdating: boolean, enabled: boolean) {
  if (!isUpdating) {
    return "Aurral installs official slskd and shares your Library folder automatically. Enter a Soulseek login or pick a new username and password.";
  }
  return enabled
    ? "Enter your Soulseek username and password. slskd restarts with the new login."
    : "Enter your Soulseek username and password. slskd stays off until you enable it.";
}

function managedSetupSubmitLabel(installing: boolean, isUpdating: boolean, enabled: boolean) {
  if (installing) {
    if (!isUpdating) return "Installing slskd…";
    return enabled ? "Reconnecting…" : "Saving…";
  }
  if (!isUpdating) return "Install and connect";
  return enabled ? "Save and reconnect" : "Save login";
}

function ManagedSlskdSetupView({
  definition,
  isUpdating,
  enabled,
  username,
  password,
  installing,
  installError,
  onUsernameChange,
  onPasswordChange,
  onSubmit,
  onCancelEdit,
  onSwitchManual,
}: {
  definition: DownloadClientDefinition;
  isUpdating: boolean;
  enabled: boolean;
  username: string;
  password: string;
  installing: boolean;
  installError: string | null;
  onUsernameChange: (value: string) => void;
  onPasswordChange: (value: string) => void;
  onSubmit: (event: FormEvent) => void;
  onCancelEdit: () => void;
  onSwitchManual: () => void;
}) {
  return (
    <SettingsPage title={definition.label} back="Downloads">
      <form onSubmit={onSubmit}>
        <SettingsGroup note={managedSetupNote(isUpdating, enabled)}>
          <SettingsRow label="Username" htmlFor="managed-slskd-username">
            <SettingsInput
              id="managed-slskd-username"
              placeholder="username"
              autoComplete="username"
              required
              disabled={installing}
              value={username}
              onChange={(event) => onUsernameChange(event.target.value)}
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
              onChange={(event) => onPasswordChange(event.target.value)}
            />
          </SettingsRow>
          <SettingsActions status={installError ? { tone: "error", message: installError } : null}>
            <button type="submit" className="btn btn-primary btn-sm" disabled={installing}>
              {installing ? <DotLoader size="xs" label={null} /> : null}
              {managedSetupSubmitLabel(installing, isUpdating, enabled)}
            </button>
            {isUpdating ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={installing}
                onClick={onCancelEdit}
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
          onClick={onSwitchManual}
        >
          Already running slskd? Connect manually
        </button>
      ) : null}
    </SettingsPage>
  );
}

function ManagedSlskdStatusNotes({
  managed,
  testStatus,
}: {
  managed: ManagedSlskdStatus;
  testStatus: SlskdTestStatus;
}) {
  const showEmptyShareWarning =
    managed.status === "running" &&
    managed.sharedFiles === 0 &&
    managed.skippedFiles === 0 &&
    !managed.scanningShares;
  return (
    <>
      {showEmptyShareWarning ? (
        <SettingsNote tone="warning">
          Your Library is empty. Some Soulseek peers block accounts with 0 shared files until music
          lands.
        </SettingsNote>
      ) : null}
      {managed.skippedFiles > 0 ? (
        <SettingsNote tone="warning">
          {managed.skippedFiles.toLocaleString()} Library{" "}
          {managed.skippedFiles === 1 ? "file" : "files"} on another drive or unsupported filesystem
          could not be shared.
        </SettingsNote>
      ) : null}
      {managed.error ? <SettingsNote tone="error">{managed.error}</SettingsNote> : null}
      {testStatus?.tone === "warning" ? (
        <SettingsNote tone="warning">{testStatus.message}</SettingsNote>
      ) : null}
    </>
  );
}

function ManagedSlskdStatusActions({
  managed,
  updatingSlskd,
  uninstalling,
  testing,
  testStatus,
  onUpdateSlskd,
  onTest,
  onEditAccount,
  onRequestUninstall,
}: {
  managed: ManagedSlskdStatus;
  updatingSlskd: boolean;
  uninstalling: boolean;
  testing: boolean;
  testStatus: SlskdTestStatus;
  onUpdateSlskd: () => void;
  onTest: () => void;
  onEditAccount: () => void;
  onRequestUninstall: () => void;
}) {
  const actionStatus = testStatus?.tone === "warning" ? null : testStatus;
  const showUpdateButton = Boolean(managed.updateAvailable && managed.latestVersion);
  const showLoginButton = managed.status === "running" && !managed.loggedIn;

  return (
    <SettingsActions status={actionStatus}>
      {showUpdateButton ? (
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={updatingSlskd || uninstalling}
          onClick={onUpdateSlskd}
        >
          {updatingSlskd ? (
            <>
              <DotLoader size="xs" label={null} />
              Updating…
            </>
          ) : (
            `Update to ${managed.latestVersion}`
          )}
        </button>
      ) : null}
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        disabled={testing || updatingSlskd || managed.status !== "running"}
        onClick={onTest}
      >
        {testing ? (
          <>
            <DotLoader size="xs" label={null} />
            Testing…
          </>
        ) : (
          "Test connection"
        )}
      </button>
      {showLoginButton ? (
        <button type="button" className="btn btn-secondary btn-sm" onClick={onEditAccount}>
          Update login
        </button>
      ) : null}
      <button
        type="button"
        className="btn btn-ghost-danger btn-sm"
        disabled={uninstalling}
        onClick={onRequestUninstall}
      >
        Uninstall slskd
      </button>
    </SettingsActions>
  );
}

function ManagedSlskdStatusGroup({
  managed,
  rescanning,
  updatingSlskd,
  uninstalling,
  testing,
  testStatus,
  onRescan,
  onUpdateSlskd,
  onTest,
  onEditAccount,
  onRequestUninstall,
}: {
  managed: ManagedSlskdStatus;
  rescanning: boolean;
  updatingSlskd: boolean;
  uninstalling: boolean;
  testing: boolean;
  testStatus: SlskdTestStatus;
  onRescan: () => void;
  onUpdateSlskd: () => void;
  onTest: () => void;
  onEditAccount: () => void;
  onRequestUninstall: () => void;
}) {
  const status = statusDisplay(managed);
  const shared = sharedLibraryLabel(managed);
  const scanning = rescanning || managed.scanningShares;
  const toneSuffix = status.tone !== "ok" ? ` downloads-slskd-status--${status.tone}` : "";
  const dotSuffix = status.tone !== "ok" ? ` downloads-slskd-dot--${status.tone}` : "";

  return (
    <SettingsGroup
      title="Managed slskd"
      actions={
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={scanning || managed.status !== "running"}
          onClick={onRescan}
        >
          {scanning ? "Scanning…" : "Rescan shares"}
        </button>
      }
    >
      <SettingsRow label="Status">
        <span className={`downloads-slskd-status${toneSuffix}`}>
          <span className={`downloads-slskd-dot${dotSuffix}`} aria-hidden="true" />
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
      <ManagedSlskdStatusNotes managed={managed} testStatus={testStatus} />
      <ManagedSlskdStatusActions
        managed={managed}
        updatingSlskd={updatingSlskd}
        uninstalling={uninstalling}
        testing={testing}
        testStatus={testStatus}
        onUpdateSlskd={onUpdateSlskd}
        onTest={onTest}
        onEditAccount={onEditAccount}
        onRequestUninstall={onRequestUninstall}
      />
    </SettingsGroup>
  );
}

function ManagedSlskdConnection() {
  const { settings, fetchSettings, showSuccess } = useServerSettings();
  const { url, apiKey } = settings.integrations.slskd;
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const rotation = useMutation({
    mutationFn: () => parseResponse(managedSlskdInstallClient["api-key"].rotate.$post()),
    onSuccess: async (status) => {
      queryClient.setQueryData(queryKeys.managedSlskd, status);
      await fetchSettings();
      setConfirming(false);
      showSuccess("slskd API key rotated.");
    },
  });

  return (
    <>
      <AddressRow
        label="Server URL"
        help={<span className="downloads-slskd-connection">This computer only</span>}
        address={url}
        copyLabel="Copy server URL"
        stack={false}
      />
      <SettingsRow
        label="API key"
        help={
          <button
            className="btn btn-ghost-danger btn-xs downloads-slskd-connection"
            type="button"
            onClick={() => setConfirming(true)}
          >
            Rotate key…
          </button>
        }
      >
        <ApiKeyControls key={rotation.submittedAt} apiKey={apiKey} maskLength={12} />
        <ConfirmModal
          open={confirming}
          title="Rotate slskd API key?"
          body="The old key will stop working. Aurral will restart slskd if it’s running. You’ll need to paste the new key into any plugins or apps that use it."
          confirmLabel="Rotate key"
          busyLabel="Rotating…"
          busy={rotation.isPending}
          error={
            rotation.error &&
            getApiErrorMessage(rotation.error, "Could not rotate the slskd API key.")
          }
          onCancel={() => {
            setConfirming(false);
            rotation.reset();
          }}
          onConfirm={() => rotation.mutate()}
        />
      </SettingsRow>
    </>
  );
}

function ManagedSlskdAdvancedGroup({
  config,
  defaultPriority,
  switchingManual,
  onEditAccount,
  onUpdateSlskd,
  onSwitchManual,
}: {
  config: Record<string, unknown>;
  defaultPriority: unknown;
  switchingManual: boolean;
  onEditAccount: () => void;
  onUpdateSlskd: (patch: Record<string, unknown>) => void;
  onSwitchManual: () => void;
}) {
  const { hasFeature } = useAuth();
  return (
    <SettingsAdvancedGroup>
      <SettingsRow label="Soulseek login" help="Change the account managed slskd signs in with.">
        <button type="button" className="btn btn-secondary btn-sm" onClick={onEditAccount}>
          Update login
        </button>
      </SettingsRow>
      {hasFeature("managedSlskdApiKey") ? <ManagedSlskdConnection /> : null}
      <SettingsRow label="Track priority" htmlFor="managed-slskd-priority">
        <SettingsInput
          id="managed-slskd-priority"
          type="number"
          min={1}
          max={1000}
          value={String(config.priority ?? defaultPriority)}
          onChange={(event) => {
            const next = event.target.value;
            onUpdateSlskd({ priority: next === "" ? 10 : Number(next) });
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
            onUpdateSlskd({ albumPriority: next === "" ? null : Number(next) });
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
          onClick={onSwitchManual}
        >
          {switchingManual ? "Switching…" : "Switch to manual"}
        </button>
      </SettingsRow>
    </SettingsAdvancedGroup>
  );
}

function useManagedSlskdActions({
  refreshSettings,
  onClearedAccount,
  onSwitchedManual,
}: {
  refreshSettings: () => Promise<void>;
  onClearedAccount: () => void;
  onSwitchedManual: () => void;
}) {
  const { showSuccess, showError, showInfo } = useServerSettings();
  const queryClient = useQueryClient();
  const [rescanning, setRescanning] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testStatus, setTestStatus] = useState<SlskdTestStatus>(null);
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  const [uninstalling, setUninstalling] = useState(false);
  const [uninstallError, setUninstallError] = useState<string | null>(null);
  const [switchingManual, setSwitchingManual] = useState(false);
  const [updatingSlskd, setUpdatingSlskd] = useState(false);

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
      if (result.warning || ("soulseekConnected" in result && result.soulseekConnected === false)) {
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
      onClearedAccount();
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
      onSwitchedManual();
      showInfo("Switched to manual slskd configuration.");
    } catch (error) {
      const failure = readApiError(error);
      showError(failure.message || failure.error || "Could not switch to manual setup.");
    } finally {
      setSwitchingManual(false);
    }
  };

  return {
    rescanning,
    testing,
    testStatus,
    setTestStatus,
    confirmUninstall,
    setConfirmUninstall,
    uninstalling,
    uninstallError,
    setUninstallError,
    switchingManual,
    updatingSlskd,
    handleUpdateSlskd,
    handleRescan,
    handleTest,
    handleUninstall,
    handleSwitchManual,
  };
}

export function SlskdDetail({ definition }: { definition: DownloadClientDefinition }) {
  const { settings, updateSettings, fetchSettings, showSuccess, showError, showInfo } =
    useServerSettings();
  const queryClient = useQueryClient();
  const config = clientConfig(settings, definition);
  const enabled = isClientEnabled(definition, config);
  const { data: managed, isPending } = useManagedSlskd(enabled);
  const [manualOverride, setManualOverride] = useState<boolean | null>(null);
  const [editingAccount, setEditingAccount] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);

  const refreshSettings = async () => {
    await Promise.all([
      fetchSettings(),
      queryClient.invalidateQueries({ queryKey: queryKeys.managedSlskd }),
    ]);
  };

  const actions = useManagedSlskdActions({
    refreshSettings,
    onClearedAccount: () => {
      setUsername("");
      setPassword("");
    },
    onSwitchedManual: () => setManualOverride(true),
  });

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

  const isManagedConfigured = isManagedSlskdConfigured(managed);
  const showManual = shouldShowManualSlskd(manualOverride, isManagedConfigured, managed, config);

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
    actions.setTestStatus(null);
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
      <ManagedSlskdSetupView
        definition={definition}
        isUpdating={isUpdating}
        enabled={enabled}
        username={username}
        password={password}
        installing={installing}
        installError={installError}
        onUsernameChange={(value) => {
          setInstallError(null);
          setUsername(value);
        }}
        onPasswordChange={(value) => {
          setInstallError(null);
          setPassword(value);
        }}
        onSubmit={handleInstall}
        onCancelEdit={() => {
          setEditingAccount(false);
          setInstallError(null);
          setPassword("");
        }}
        onSwitchManual={() => setManualOverride(true)}
      />
    );
  }

  const startEditAccount = () => {
    setUsername(managed.username);
    setPassword("");
    setInstallError(null);
    setEditingAccount(true);
  };

  return (
    <SettingsPage title={definition.label} back="Downloads">
      <SettingsGroup>
        <SettingsRow label="Enable slskd" htmlFor="managed-slskd-enabled">
          <PillToggle
            id="managed-slskd-enabled"
            checked={enabled}
            aria-label="Enable slskd"
            onChange={(event) => updateSlskd({ enabled: event.target.checked })}
          />
        </SettingsRow>
      </SettingsGroup>

      <ManagedSlskdStatusGroup
        managed={managed}
        rescanning={actions.rescanning}
        updatingSlskd={actions.updatingSlskd}
        uninstalling={actions.uninstalling}
        testing={actions.testing}
        testStatus={actions.testStatus}
        onRescan={actions.handleRescan}
        onUpdateSlskd={actions.handleUpdateSlskd}
        onTest={actions.handleTest}
        onEditAccount={startEditAccount}
        onRequestUninstall={() => {
          actions.setUninstallError(null);
          actions.setConfirmUninstall(true);
        }}
      />

      <ManagedSlskdAdvancedGroup
        config={config}
        defaultPriority={definition.defaults.priority}
        switchingManual={actions.switchingManual}
        onEditAccount={startEditAccount}
        onUpdateSlskd={updateSlskd}
        onSwitchManual={actions.handleSwitchManual}
      />

      <ConfirmModal
        open={actions.confirmUninstall}
        title="Uninstall managed slskd?"
        body="This stops slskd, removes its downloaded binary and app data, and disconnects your Soulseek account from Aurral. Your Library files stay untouched."
        confirmLabel="Uninstall"
        busyLabel="Uninstalling…"
        busy={actions.uninstalling}
        error={actions.uninstallError}
        onCancel={() => actions.setConfirmUninstall(false)}
        onConfirm={actions.handleUninstall}
      />
    </SettingsPage>
  );
}
