import { useState, type ReactNode } from "react";
import { parseResponse } from "hono/client";
import { downloadClientSettingsClient } from "../../../../utils/api/clients/downloadClientSettings.ts";
import { DotLoader } from "../../../../components/DotLoader";
import { SettingsAdapterFields } from "../../components/SettingsAdapterFields";
import { useServerSettings, useSettingsForm } from "../../SettingsProviders";
import StatePanel from "../../../../components/StatePanel";
import {
  SettingsActions,
  SettingsGroup,
  SettingsNote,
  SettingsPage,
  SettingsServiceRow,
} from "../../SettingsLayout";
import { readApiError } from "../../../../utils/api/errors.ts";

type ServerSettings = ReturnType<typeof useServerSettings>;
type DownloadClientSettings = NonNullable<ServerSettings["downloadClientSettings"]>;
export type DownloadClientDefinition = DownloadClientSettings[keyof DownloadClientSettings] & {
  key: keyof DownloadClientSettings;
  healthKey?: keyof NonNullable<ServerSettings["health"]>;
};
type TestStatus =
  | { tone: "success" | "error"; message: string }
  | { tone: "warning"; message: string };

export const clientConfig = (
  settings: ServerSettings["settings"],
  definition: DownloadClientDefinition,
): Record<string, unknown> => settings.integrations[definition.key];

export function isClientEnabled(
  definition: DownloadClientDefinition,
  config: Record<string, unknown>,
) {
  return definition.enabledDefault === true ? config.enabled !== false : config.enabled === true;
}

export function isClientConfigured(
  definition: DownloadClientDefinition,
  config: Record<string, unknown>,
  health: ServerSettings["health"],
) {
  if (definition.healthKey) return health?.[definition.healthKey] === true;
  return definition.validation.required.every((key) => String(config[key] || "").trim());
}

function missingRequiredFields(
  definition: DownloadClientDefinition,
  config: Record<string, unknown>,
) {
  return definition.validation.required
    .filter((key) => !String(config[key] || "").trim())
    .map((key) => definition.fields.find((field) => field.key === key)?.label || key);
}

function validateClient(
  definition: DownloadClientDefinition,
  config: Record<string, unknown>,
): string | null {
  if (definition.testRequiresEnabled && !isClientEnabled(definition, config)) {
    return `Enable ${definition.label} and enter its required settings first.`;
  }
  const missing = missingRequiredFields(definition, config);
  if (missing.length > 0) {
    return `Enter ${missing.join(" and ")} first.`;
  }
  return null;
}

export function DownloadClientDetail({
  definition,
  footer,
}: {
  definition: DownloadClientDefinition;
  footer?: ReactNode;
}) {
  const { settings, updateSettings } = useServerSettings();
  const [testing, setTesting] = useState(false);
  const [testStatus, setTestStatus] = useState<TestStatus | null>(null);
  const form = useSettingsForm();
  const saved = clientConfig(settings, definition);
  const [draft, setDraft] = useState<Record<string, unknown> | null>(() =>
    isClientEnabled(definition, saved) ? null : { ...saved, enabled: true },
  );
  const config = draft ?? saved;
  const withConfig = (next: Record<string, unknown>) => ({
    ...settings,
    integrations: { ...settings.integrations, [definition.key]: next },
  });

  const update = (patch: Record<string, unknown>) => {
    if (form.error) form.reset();
    setTestStatus(null);
    if (draft) setDraft({ ...draft, ...patch });
    else updateSettings(withConfig({ ...saved, ...patch }));
  };

  const fail = (message: string) => {
    setTestStatus({ tone: "error", message });
  };

  const test = async () => {
    if (form.error) form.reset();
    const validationError = validateClient(definition, config);
    if (validationError) {
      fail(validationError);
      return;
    }

    setTestStatus(null);
    setTesting(true);
    try {
      const result = await parseResponse(
        downloadClientSettingsClient["download-clients"][":key"].test.$post({
          param: { key: encodeURIComponent(definition.key) },
          json: config,
        }),
      );
      if (result.warning) {
        setTestStatus({
          tone: "warning",
          message:
            result.message || `${definition.label} is reachable, but its service is not connected.`,
        });
      } else {
        setTestStatus({ tone: "success", message: result.message || "Connected." });
      }
    } catch (error) {
      const failure = readApiError(error);
      fail(
        failure.message || failure.error || failure.text || `${definition.label} connection failed`,
      );
    } finally {
      setTesting(false);
    }
  };

  const status = form.error ?? testStatus;
  const fields = draft
    ? { ...definition, fields: definition.fields.filter((field) => field.key !== "enabled") }
    : definition;
  return (
    <SettingsPage title={definition.label} back="Downloads">
      <form
        inert={form.saving || testing}
        onSubmit={(event) => {
          event.preventDefault();
          if (!draft) return;
          const error = validateClient(definition, draft);
          if (error) fail(error);
          else form.save(withConfig(draft));
        }}
      >
        <SettingsAdapterFields definition={fields} settings={config} onChange={update} />
        <ClientActions adding={draft !== null} testing={testing} status={status} onTest={test} />
      </form>
      {footer}
    </SettingsPage>
  );
}

function ClientActions({
  adding,
  testing,
  status,
  onTest,
}: {
  adding: boolean;
  testing: boolean;
  status: TestStatus | null;
  onTest: () => void;
}) {
  return (
    <SettingsGroup note={adding ? "This source stays off until you add it." : undefined}>
      <SettingsActions status={status?.tone === "warning" ? null : status}>
        {adding ? (
          <button type="submit" className="btn btn-primary btn-sm">
            Add source
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={testing}
          onClick={onTest}
        >
          {testing ? <DotLoader size="xs" label={null} /> : null}
          {testing ? "Testing…" : "Test connection"}
        </button>
      </SettingsActions>
      {status?.tone === "warning" ? (
        <SettingsNote tone="warning">{status.message}</SettingsNote>
      ) : null}
    </SettingsGroup>
  );
}

export const ytdlpDetail = "YouTube Music · Tracks only";

export function AddDownloadClient({ available }: { available: DownloadClientDefinition[] }) {
  return (
    <SettingsPage title="Add source" back="Downloads">
      {available.length ? (
        <SettingsGroup>
          {available.map((definition) => (
            <SettingsServiceRow
              key={definition.key}
              name={definition.label}
              detail={definition.key === "ytdlp" ? ytdlpDetail : definition.subtitle}
              to={`downloads/${definition.key}`}
            />
          ))}
        </SettingsGroup>
      ) : (
        <StatePanel title="All download sources are on" />
      )}
    </SettingsPage>
  );
}
