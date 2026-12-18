import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { ConfirmModal } from "../../../components/ConfirmModal";
import PillToggle from "../../../components/PillToggle";
import RouteLink from "../../../components/RouteLink";
import { Select } from "../../../components/Select";
import StatePanel from "../../../components/StatePanel";
import { useAuth } from "../../../contexts/AuthContext";
import { useToast } from "../../../contexts/ToastContext";
import { queryKeys } from "../../../queryClient.ts";
import { pluginsClient } from "../../../utils/api/clients/plugins.ts";
import { getApiErrorMessage } from "../../../utils/api/errors.ts";
import {
  CommaTokenInput,
  fetchGenreSuggestions,
} from "../../playlists/components/CommaTokenInput.tsx";
import { SettingsCommitInput } from "../components/SettingsField";
import { SettingsGroup, SettingsPage, SettingsRow } from "../SettingsLayout";

type PersonalPlugin = InferResponseType<typeof pluginsClient.personal.$get, 200>["plugins"][number];

function PersonalSecretField({
  id,
  field,
  saved,
  save,
  clearSecret,
}: {
  id: string;
  field: PersonalPlugin["fields"][number];
  saved: boolean;
  save: (value: string) => void;
  clearSecret: () => void;
}) {
  const help = saved
    ? [field.help, "Saved privately for your account."].filter(Boolean).join(" ")
    : field.help;
  return (
    <SettingsRow label={field.label} htmlFor={id} help={help}>
      <div className="plugin-item__actions">
        <SettingsCommitInput
          id={id}
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={saved ? "Enter new value to replace" : field.placeholder}
          value=""
          onCommit={(next) => {
            const trimmed = next.trim();
            if (trimmed) save(trimmed);
          }}
        />
        {saved ? (
          <button type="button" className="btn btn-secondary btn-sm" onClick={clearSecret}>
            Clear
          </button>
        ) : null}
      </div>
    </SettingsRow>
  );
}

function PersonalTagsField({
  field,
  current,
  save,
}: {
  field: PersonalPlugin["fields"][number];
  current: string;
  save: (value: string) => void;
}) {
  const [tagsDraft, setTagsDraft] = useState<string | null>(null);
  return (
    <SettingsRow label={field.label} help={field.help} stack>
      <CommaTokenInput
        value={tagsDraft ?? current}
        placeholder={field.placeholder}
        fetchSuggestions={fetchGenreSuggestions}
        suggestionLabel={field.label}
        onChange={setTagsDraft}
        onCommit={(tags) => {
          const next = tags.join(", ");
          if (next !== current) save(next);
          setTagsDraft(null);
        }}
      />
    </SettingsRow>
  );
}

function PersonalTextField({
  id,
  field,
  value,
  save,
}: {
  id: string;
  field: PersonalPlugin["fields"][number];
  value: string | number | boolean | undefined;
  save: (value: string | number | boolean) => void;
}) {
  return (
    <SettingsRow label={field.label} htmlFor={id} help={field.help}>
      <SettingsCommitInput
        id={id}
        type={field.type === "number" ? "number" : "text"}
        autoComplete="off"
        spellCheck={false}
        placeholder={field.placeholder}
        value={value === undefined ? "" : String(value)}
        onCommit={(next) =>
          save(field.type === "number" && next.trim() !== "" ? Number(next) : next.trim())
        }
      />
    </SettingsRow>
  );
}

function PersonalField({
  plugin,
  field,
  save,
  clearSecret,
}: {
  plugin: PersonalPlugin;
  field: PersonalPlugin["fields"][number];
  save: (value: string | number | boolean) => void;
  clearSecret: () => void;
}) {
  const id = `personal-plugin-${plugin.id}-${field.key}`;
  const value = plugin.values[field.key];

  if (field.type === "boolean") {
    return (
      <SettingsRow label={field.label} htmlFor={id} help={field.help}>
        <PillToggle
          id={id}
          aria-label={field.label}
          checked={value === true}
          onChange={(event) => save(event.target.checked)}
        />
      </SettingsRow>
    );
  }
  if (field.type === "select") {
    const options = (field.options ?? []).map((option) => ({
      value: option.value,
      label: option.label,
    }));
    return (
      <SettingsRow label={field.label} htmlFor={id} help={field.help}>
        <Select
          id={id}
          value={value === undefined ? (options[0]?.value ?? "") : String(value)}
          options={options}
          onChange={(next) => save(next)}
        />
      </SettingsRow>
    );
  }
  if (field.type === "tags") {
    return (
      <PersonalTagsField
        field={field}
        current={value === undefined ? "" : String(value)}
        save={save}
      />
    );
  }
  if (field.type === "password") {
    return (
      <PersonalSecretField
        id={id}
        field={field}
        saved={plugin.configuredSecrets.includes(field.key)}
        save={save}
        clearSecret={clearSecret}
      />
    );
  }
  return <PersonalTextField id={id} field={field} value={value} save={save} />;
}

function PersonalPluginCard({ plugin }: { plugin: PersonalPlugin }) {
  const qc = useQueryClient();
  const { showSuccess, showError } = useToast();
  const [confirmClear, setConfirmClear] = useState(false);

  const refresh = () => qc.invalidateQueries({ queryKey: ["plugins"] });

  const saveSettings = useMutation({
    mutationFn: (payload: { settings?: Record<string, unknown>; clearSecrets?: string[] }) =>
      parseResponse(
        pluginsClient[":id"]["personal-settings"].$put({
          param: { id: plugin.id },
          json: payload,
        }),
      ),
    onSuccess: refresh,
    onError: (error) => showError(getApiErrorMessage(error, "Couldn't save your preference")),
  });

  const clearAll = useMutation({
    mutationFn: () =>
      parseResponse(
        pluginsClient[":id"]["personal-settings"].$delete({ param: { id: plugin.id } }),
      ),
    onSuccess: async () => {
      setConfirmClear(false);
      await refresh();
      showSuccess(`Cleared your ${plugin.name} preferences`);
    },
    onError: (error) => showError(getApiErrorMessage(error, "Couldn't clear your preferences")),
  });

  const savePrefs = useMutation({
    mutationFn: (patch: { pinned?: boolean; hiddenPlacements?: string[] }) =>
      parseResponse(
        pluginsClient[":id"].preferences.$put({
          param: { id: plugin.id },
          json: patch,
        }),
      ),
    onSuccess: refresh,
    onError: (error) => showError(getApiErrorMessage(error, "Couldn't save placement preference")),
  });

  const hidden = new Set(plugin.hiddenPlacements);
  const togglePlacement = (key: string, visible: boolean) => {
    const next = new Set(hidden);
    if (visible) next.delete(key);
    else next.add(key);
    savePrefs.mutate({ hiddenPlacements: [...next] });
  };

  const hasSavedPersonal =
    Object.keys(plugin.values).length > 0 || plugin.configuredSecrets.length > 0;

  return (
    <SettingsGroup title={plugin.name} note={plugin.description ?? undefined}>
      {plugin.home ? (
        <SettingsRow label={plugin.home.title} help="Pin this plugin's home page to your sidebar.">
          <div className="plugin-item__actions">
            <RouteLink
              to={`/plugins/${encodeURIComponent(plugin.id)}/${plugin.home.page}`}
              className="btn btn-secondary btn-sm"
            >
              Open
            </RouteLink>
            <PillToggle
              aria-label={`Pin ${plugin.home.title} to sidebar`}
              checked={plugin.pinned}
              onChange={(event) => savePrefs.mutate({ pinned: event.target.checked })}
            />
          </div>
        </SettingsRow>
      ) : null}

      {plugin.fields.map((field) => (
        <PersonalField
          key={field.key}
          plugin={plugin}
          field={field}
          save={(value) => saveSettings.mutate({ settings: { [field.key]: value } })}
          clearSecret={() => saveSettings.mutate({ clearSecrets: [field.key] })}
        />
      ))}

      {plugin.placements.map((placement) => (
        <SettingsRow
          key={placement.key}
          label={placement.label}
          help="Only changes where this plugin appears for your account."
        >
          <PillToggle
            aria-label={`Show ${plugin.name} in ${placement.label}`}
            checked={!hidden.has(placement.key)}
            onChange={(event) => togglePlacement(placement.key, event.target.checked)}
          />
        </SettingsRow>
      ))}

      {plugin.fields.length > 0 && hasSavedPersonal ? (
        <SettingsRow
          label="Disconnect"
          help="Remove your saved personal settings and credentials for this plugin."
        >
          <button
            type="button"
            className="btn btn-ghost-danger btn-sm"
            onClick={() => setConfirmClear(true)}
          >
            Clear saved data
          </button>
        </SettingsRow>
      ) : null}

      <ConfirmModal
        open={confirmClear}
        title={`Clear ${plugin.name} settings?`}
        body="This removes only your personal settings and saved credentials for this plugin. Shared server settings and other listeners are unaffected."
        confirmLabel="Clear"
        tone="danger"
        busyLabel="Clearing…"
        busy={clearAll.isPending}
        onConfirm={() => clearAll.mutate()}
        onCancel={() => setConfirmClear(false)}
      />
    </SettingsGroup>
  );
}

export function MyPluginsSection() {
  const { user, hasFeature } = useAuth();
  const canLoad = Boolean(user && hasFeature("pluginPersonalSettings"));
  const query = useQuery({
    queryKey: queryKeys.pluginPersonal(user?.id),
    enabled: canLoad,
    queryFn: ({ signal }) => parseResponse(pluginsClient.personal.$get({}, { init: { signal } })),
  });

  const plugins = query.data?.plugins ?? [];

  let body: React.ReactNode = plugins.map((plugin) => (
    <PersonalPluginCard key={plugin.id} plugin={plugin} />
  ));
  if (query.isError) {
    body = (
      <StatePanel
        role="alert"
        title="Couldn't load plugin preferences"
        message={getApiErrorMessage(query.error, "Try again in a moment.")}
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  } else if (!query.isPending && plugins.length === 0) {
    body = (
      <StatePanel
        title="No personal plugin options"
        message="Active plugins with personal settings, home pages, or page sections will appear here."
      />
    );
  }

  return <SettingsPage title="My plugins">{body}</SettingsPage>;
}
