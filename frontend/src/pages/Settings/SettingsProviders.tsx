import { createContext, useContext, useEffect, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { useSettingsRoute } from "../../navigation/settingsRoute";
import { useToast } from "../../contexts/ToastContext";
import { getApiErrorMessage } from "../../utils/api/errors";
import StatePanel from "../../components/StatePanel";
import { DotLoader } from "../../components/DotLoader";
import { useSettingsData } from "./hooks/useSettingsData";
import { SettingsPage, SettingsSavingContext } from "./SettingsLayout";
import type { SettingsSectionId } from "./settingsSections";

type ServerSettings = ReturnType<typeof useSettingsData> & ReturnType<typeof useToast>;

const ServerSettingsContext = createContext<ServerSettings | null>(null);

const HEALTH_SECTIONS = new Set<SettingsSectionId>(["system", "library", "notifications"]);

export function ServerSettingsProvider({
  section,
  children,
}: {
  section: SettingsSectionId;
  children: ReactNode;
}) {
  const toast = useToast();
  const data = useSettingsData(toast.showSuccess, toast.showError, section === "downloads");
  const parentSaving = useContext(SettingsSavingContext);
  const { refreshHealth } = data;

  useEffect(() => {
    if (HEALTH_SECTIONS.has(section)) void refreshHealth();
  }, [refreshHealth, section]);

  return (
    <ServerSettingsContext.Provider value={{ ...data, ...toast }}>
      <SettingsSavingContext.Provider value={parentSaving || data.saving}>
        {children}
      </SettingsSavingContext.Provider>
    </ServerSettingsContext.Provider>
  );
}

export function useOptionalServerSettings() {
  return useContext(ServerSettingsContext);
}

export function useServerSettings() {
  const value = useContext(ServerSettingsContext);
  if (!value?.settings) throw new Error("Server settings are not loaded");
  return { ...value, settings: value.settings };
}

export function useSettingsForm() {
  const { saveForm } = useServerSettings();
  const { back } = useSettingsRoute();
  const { mutate, isPending, error, reset } = useMutation({ mutationFn: saveForm });
  return {
    save: (next: NonNullable<ServerSettings["settings"]>) => mutate(next, { onSuccess: back }),
    saving: isPending,
    reset,
    error: error
      ? {
          tone: "error" as const,
          message: getApiErrorMessage(error, "Couldn’t save changes. Try again."),
        }
      : null,
  };
}

export function ServerSettingsGate({ title, children }: { title: string; children: ReactNode }) {
  const data = useOptionalServerSettings();
  if (!data) throw new Error("Missing server settings provider");
  if (data.settings) return children;
  if (data.loadFailed)
    return (
      <SettingsPage title={title}>
        <StatePanel role="alert" title="Couldn’t load settings" onRetry={data.fetchSettings} />
      </SettingsPage>
    );
  return (
    <SettingsPage title={title}>
      <p className="settings-loading">
        <DotLoader size="sm" label={null} /> Loading settings…
      </p>
    </SettingsPage>
  );
}
