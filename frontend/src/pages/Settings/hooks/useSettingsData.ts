import { useState, useEffect, useRef, useCallback } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { useToast } from "../../../contexts/ToastContext";
import { fetchHealth, refetchHealth } from "../../../utils/appHealth.ts";
import { parseResponse } from "hono/client";
import { settingsClient } from "../../../utils/api/clients/settings.ts";
import { downloadClientSettingsClient } from "../../../utils/api/clients/downloadClientSettings.ts";
import { refetchDiscoveryStatus } from "../../../hooks/useDiscoveryStatus";
import { discoveryClient } from "../../../utils/api/clients/discovery.ts";
import { DISCOVERY_MANUAL_REFRESH_KEY } from "../../../utils/discoverRecentNavigation.ts";
import { createSettingsDraft } from "./settingsDraft";
import { normalizeSettings, type SettingsState } from "../utils";
import { queryClient, queryKeys } from "../../../queryClient.ts";
import { appSettingsQueryOptions } from "../../../queryOptions.ts";
import { afterTextEntry } from "../../../utils/afterTextEntry.ts";
import { setDateTimeFormat } from "../../../utils/dateTime.ts";
import { getApiErrorMessage, readApiError } from "../../../utils/api/errors.ts";

type Toast = ReturnType<typeof useToast>["showSuccess"];

const SETTINGS_SAVE_KEY = ["settings", "save"];

const settingsSaveSettled = () =>
  new Promise<void>((resolve) => {
    const idle = () => queryClient.isMutating({ mutationKey: SETTINGS_SAVE_KEY }) === 0;
    if (idle()) {
      resolve();
      return;
    }
    const unsubscribe = queryClient.getMutationCache().subscribe(() => {
      if (!idle()) return;
      unsubscribe();
      resolve();
    });
  });

export function useSettingsData(showSuccess: Toast, showError: Toast, downloads: boolean) {
  const [settings, setSettings] = useState<SettingsState | null>(null);
  const draft = useRef<ReturnType<typeof createSettingsDraft> | null>(null);
  const settingsQuery = useQuery({ ...appSettingsQueryOptions(), enabled: false });
  const downloadClientQuery = useQuery({
    queryKey: queryKeys.downloadClientSettings,
    queryFn: ({ signal }) =>
      parseResponse(
        downloadClientSettingsClient["download-clients"].$get({}, { init: { signal } }),
      ),
    enabled: downloads,
    staleTime: 30_000,
  });
  const healthQuery = useQuery({
    queryKey: queryKeys.appHealth,
    queryFn: ({ signal }) => fetchHealth(signal),
    staleTime: 30_000,
  });
  const health = healthQuery.data ?? null;
  const settingsSaveMutation = useMutation({
    mutationKey: SETTINGS_SAVE_KEY,
    mutationFn: (json: SettingsState) => parseResponse(settingsClient.$post({ json })),
    scope: { id: "app-settings" },
    onSuccess: (savedSettings) => {
      queryClient.setQueryData(queryKeys.appSettings, savedSettings);
      queryClient.invalidateQueries({ queryKey: queryKeys.appHealth });
      // Some settings change what the Library endpoints return without changing
      // the query key, so mark the Library views stale on save.
      queryClient.invalidateQueries({ queryKey: queryKeys.libraryViewPrefix });
      queryClient.invalidateQueries({ queryKey: queryKeys.libraryPagePrefix });
    },
  });
  const downloadClientSettings = downloadClientQuery.data?.clients || null;
  const saving = settingsSaveMutation.isPending;
  const { mutateAsync: saveSettings } = settingsSaveMutation;
  const { refetch: refetchSettings } = settingsQuery;

  const refreshHealth = useCallback(async () => {
    try {
      return await refetchHealth();
    } catch {
      return null;
    }
  }, []);

  const persist = useCallback(
    async (next: SettingsState) => {
      const saved = normalizeSettings(await saveSettings(next));
      setDateTimeFormat(saved.dateTimeFormat);
      return saved;
    },
    [saveSettings],
  );

  const fetchSettings = useCallback(async () => {
    await settingsSaveSettled();
    const previous = draft.current;
    const result = await refetchSettings();
    if (draft.current !== previous || previous?.dirty) return;
    if (!result.isSuccess) return;
    const initial = normalizeSettings(result.data);
    draft.current = createSettingsDraft(initial, persist, setSettings);
    setSettings(initial);
  }, [persist, refetchSettings]);

  const handleSaveSettings = useCallback(
    async (override?: SettingsState) => {
      const editor = draft.current;
      if (!editor) return false;
      if (override) editor.edit(override);
      try {
        await editor.flush();
        return true;
      } catch (error) {
        showError(getApiErrorMessage(error, "Couldn’t save settings. Try again."));
        return false;
      }
    },
    [showError],
  );

  const flushSettings = useCallback(() => {
    if (draft.current?.unsent) void handleSaveSettings();
  }, [handleSaveSettings]);

  useEffect(() => {
    void Promise.resolve().then(fetchSettings);
    return flushSettings;
  }, [fetchSettings, flushSettings]);

  const updateSettings = useCallback(
    (next: SettingsState) => {
      draft.current?.edit(next);
      afterTextEntry(flushSettings);
    },
    [flushSettings],
  );

  const saveForm = useCallback(async (next: SettingsState) => {
    if (!draft.current) throw new Error("Server settings are not loaded");
    await draft.current.flush(next);
  }, []);

  const discoveryRefreshMutation = useMutation({
    mutationFn: () => parseResponse(discoveryClient.refresh.$post()),
    onSuccess: () => {
      localStorage.setItem(DISCOVERY_MANUAL_REFRESH_KEY, "1");
    },
    onError: (err) => {
      const failure = readApiError(err);
      showError("Failed to start refresh: " + (failure.message || failure.error || failure.text));
    },
    onSettled: () => refetchDiscoveryStatus(),
  });
  const requestingDiscoveryRefresh = discoveryRefreshMutation.isPending;
  const { mutate: requestDiscoveryRefresh } = discoveryRefreshMutation;

  const handleRefreshDiscovery = useCallback(() => {
    if (requestingDiscoveryRefresh) return;
    requestDiscoveryRefresh();
  }, [requestDiscoveryRefresh, requestingDiscoveryRefresh]);

  const clearCacheMutation = useMutation({
    mutationFn: () => parseResponse(discoveryClient.clear.$post()),
    onSuccess: async () => {
      showSuccess("Cache cleared.");
      await refreshHealth();
    },
    onError: (err) => {
      const failure = readApiError(err);
      showError("Failed to clear cache: " + (failure.message || failure.error || failure.text));
    },
  });
  const clearingCache = clearCacheMutation.isPending;
  const { mutate: clearCache } = clearCacheMutation;

  const handleClearCache = useCallback(() => {
    if (
      !window.confirm(
        "Clear cached artwork and metadata? They reload as needed. Recommendations stay.",
      )
    )
      return;
    clearCache();
  }, [clearCache]);

  return {
    health,
    settings,
    loadFailed: settingsQuery.isError && !settingsQuery.isFetching,
    clientsLoading: downloadClientQuery.isLoading,
    retryClients: downloadClientQuery.refetch,
    downloadClientSettings,
    updateSettings,
    hasUnsavedChanges: () => draft.current?.dirty ?? false,
    saving,
    handleSaveSettings,
    saveForm,
    fetchSettings,
    refreshHealth,
    requestingDiscoveryRefresh,
    clearingCache,
    handleRefreshDiscovery,
    handleClearCache,
  };
}
