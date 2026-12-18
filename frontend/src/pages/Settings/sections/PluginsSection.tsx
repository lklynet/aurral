import { useMemo, useState, type ReactNode } from "react";
import {
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
  type MutationState,
} from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { ConfirmModal } from "../../../components/ConfirmModal";
import { DotLoader } from "../../../components/DotLoader";
import DownloadFolderField from "../../../components/DownloadFolderField";
import { AlertCircle, ExternalLink } from "../../../components/icons";
import PillToggle from "../../../components/PillToggle";
import { Select } from "../../../components/Select";
import { useToast } from "../../../contexts/ToastContext";
import { queryKeys } from "../../../queryClient.ts";
import { API_BASE_URL } from "../../../utils/api/core.ts";
import { pluginsClient } from "../../../utils/api/clients/plugins.ts";
import { formatRelativeTime } from "../../../utils/dateTime.ts";
import { copyText } from "../../../utils/shareLink.ts";
import { SettingsCommitInput, SettingsInput, SettingsTextarea } from "../components/SettingsField";
import {
  CommaTokenInput,
  fetchGenreSuggestions,
  suggestFromList,
} from "../../playlists/components/CommaTokenInput.tsx";
import { SettingsLink, useSettingsRoute } from "../../../navigation/settingsRoute.tsx";
import {
  SettingsActions,
  SettingsAdvancedGroup,
  SettingsGroup,
  SettingsNote,
  SettingsPage,
  SettingsRow,
  useSettingsItem,
  type ServiceStatus,
} from "../SettingsLayout";
import { readApiError } from "../../../utils/api/errors.ts";
import { COMMUNITY_PLUGINS_URL } from "../../../../../lib/officialPlugins.ts";

type PluginList = InferResponseType<typeof pluginsClient.$get, 200>;
type Plugin = PluginList["plugins"][number];
type Manifest = NonNullable<Plugin["manifest"]>;
type Patch = {
  enabled?: boolean;
  settings?: Plugin["settings"];
  priority?: number;
  capabilities?: Record<string, boolean>;
};
type Inspected = InferResponseType<(typeof pluginsClient.install.inspect)["$post"], 200>;
type CatalogEntry = InferResponseType<typeof pluginsClient.catalog.$get, 200>["plugins"][number];

const errorText = (error: unknown, fallback: string) => {
  const failure = readApiError(error);
  return failure.error || failure.text || fallback;
};

import { usePlugins } from "../settingsIndicators";

function useRefreshPlugins() {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.plugins }),
      queryClient.invalidateQueries({ queryKey: ["plugins"] }),
    ]);
}

export function pluginSettings(
  saved: Plugin["settings"],
  pending: { variables: Patch | undefined }[],
) {
  return pending.reduce(
    (settings, { variables }) => ({ ...settings, ...variables?.settings }),
    saved,
  );
}

function useSavePlugin(plugin: Plugin) {
  const { id } = plugin;
  const refresh = useRefreshPlugins();
  const { showError } = useToast();
  const mutationKey = [...queryKeys.plugins, id];
  const pending = useMutationState<MutationState<unknown, Error, Patch>>({
    filters: { mutationKey, status: "pending" },
  });
  const { mutate } = useMutation({
    mutationKey,
    scope: { id: `plugin:${id}` },
    mutationFn: (json: Patch) => parseResponse(pluginsClient[":id"].$put({ param: { id }, json })),
    onSettled: refresh,
    onError: (error) => showError(errorText(error, "Couldn't save the plugin")),
  });
  return { mutate, settings: pluginSettings(plugin.settings, pending) };
}

export function pluginStatus(plugin: Plugin): ServiceStatus {
  if (plugin.error) return { label: "Can't load", tone: "error" };
  if (!plugin.enabled)
    return plugin.lastError
      ? { label: "Turned off", tone: "error" }
      : { label: "Off", tone: "muted" };
  if (!plugin.ready) return { label: "Needs setup", tone: "error" };
  return { label: "On" };
}

const SENSITIVE_CAPABILITY_KEYS = new Set(["api", "userAccess", "playerControl", "search"]);
const isSensitiveCapability = (key: string) =>
  SENSITIVE_CAPABILITY_KEYS.has(key) || key.startsWith("section:");

function CapabilityList({ plugin }: { plugin: Inspected["plugins"][number] }) {
  const parts = plugin.capabilities.map((capability) => (
    <span
      key={capability.key}
      className={isSensitiveCapability(capability.key) ? "settings-row__warning" : undefined}
    >
      {capability.kind}: {capability.label}
    </span>
  ));
  if (plugin.manifest.uses.length)
    parts.push(<span key="uses">Uses {plugin.manifest.uses.join(", ")}</span>);
  return parts.flatMap((part, index) => (index ? [", ", part] : [part]));
}

function TagsField({
  setting,
  value,
  save,
}: {
  setting: Manifest["settings"][number];
  value: string;
  save: (value: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const { suggestions } = setting;
  const fetchSuggestions = useMemo(() => {
    if (!suggestions) return fetchGenreSuggestions;
    return suggestions.length ? suggestFromList(suggestions) : undefined;
  }, [suggestions]);
  return (
    <CommaTokenInput
      value={draft ?? value}
      placeholder={setting.placeholder}
      fetchSuggestions={fetchSuggestions}
      suggestionLabel={setting.label}
      onChange={setDraft}
      onCommit={(tags) => {
        const next = tags.join(", ");
        if (next !== value) save(next);
        setDraft(null);
      }}
    />
  );
}

function SettingTextField({
  id,
  setting,
  value,
  save,
}: {
  id: string;
  setting: Manifest["settings"][number];
  value: string | number | boolean | undefined;
  save: (value: string | number | boolean) => void;
}) {
  return (
    <SettingsRow label={setting.label} htmlFor={id} help={setting.help}>
      <SettingsCommitInput
        id={id}
        type={setting.type === "text" ? "text" : setting.type}
        autoComplete="off"
        spellCheck={false}
        placeholder={setting.placeholder}
        value={value === undefined ? "" : String(value)}
        onCommit={(next) =>
          save(setting.type === "number" && next.trim() !== "" ? Number(next) : next.trim())
        }
      />
    </SettingsRow>
  );
}

function SettingField({
  pluginId,
  value,
  setting,
  save,
}: {
  pluginId: string;
  value: Plugin["settings"][string] | undefined;
  setting: Manifest["settings"][number];
  save: (value: string | number | boolean) => void;
}) {
  const id = `plugin-${pluginId}-${setting.key}`;
  if (setting.type === "boolean")
    return (
      <SettingsRow label={setting.label} htmlFor={id} help={setting.help}>
        <PillToggle
          id={id}
          aria-label={setting.label}
          checked={value === true}
          onChange={(event) => save(event.target.checked)}
        />
      </SettingsRow>
    );
  if (setting.type === "select")
    return (
      <SettingsRow label={setting.label} htmlFor={id} help={setting.help}>
        <Select
          id={id}
          value={value === undefined ? (setting.options?.[0]?.value ?? "") : String(value)}
          options={(setting.options ?? []).map((option) => ({
            value: option.value,
            label: option.label,
          }))}
          onChange={(next) => save(next)}
        />
      </SettingsRow>
    );
  if (setting.type === "folder")
    return (
      <SettingsRow label={setting.label} htmlFor={id} help={setting.help} stack>
        <DownloadFolderField
          id={id}
          value={value === undefined ? "" : String(value)}
          suggestFolder={false}
          autoApplySuggestion={false}
          createOnConfirm={false}
          onChange={(next) => save(next)}
        />
      </SettingsRow>
    );
  if (setting.type === "tags")
    return (
      <SettingsRow label={setting.label} help={setting.help} stack>
        <TagsField setting={setting} value={value === undefined ? "" : String(value)} save={save} />
      </SettingsRow>
    );
  return <SettingTextField id={id} setting={setting} value={value} save={save} />;
}

function PluginTest({ plugin }: { plugin: Plugin }) {
  const refresh = useRefreshPlugins();
  const test = useMutation({
    mutationFn: () => parseResponse(pluginsClient[":id"].test.$post({ param: { id: plugin.id } })),
    onSettled: refresh,
  });
  let status: { tone: "success" | "error"; message: string } | null = null;
  if (test.isSuccess) {
    status = { tone: "success", message: test.data.message };
  } else if (test.isError) {
    status = { tone: "error", message: errorText(test.error, "The test failed") };
  }
  return (
    <SettingsActions status={status}>
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        onClick={() => test.mutate()}
        disabled={test.isPending}
      >
        {test.isPending ? <DotLoader size="xs" label={null} /> : null}
        Test
      </button>
    </SettingsActions>
  );
}

function UpdateLine({ update }: { update: NonNullable<Plugin["update"]> }) {
  return (
    <>
      Update to {update.version}
      {update.adds.length ? (
        <>
          {" · "}
          <span className="settings-row__warning">
            adds{" "}
            {update.adds.map((capability) => `${capability.kind}: ${capability.label}`).join(", ")}
          </span>
        </>
      ) : null}
    </>
  );
}

function PluginManage({ plugin }: { plugin: Plugin }) {
  const route = useSettingsRoute();
  const refresh = useRefreshPlugins();
  const { showSuccess, showError } = useToast();
  const [removing, setRemoving] = useState(false);
  const update = useMutation({
    mutationFn: () =>
      parseResponse(pluginsClient[":id"].update.$post({ param: { id: plugin.id } })),
    onSuccess: ({ installed: [updated] }) =>
      showSuccess(updated ? `Updated to ${updated.version}` : "Updated"),
    onError: (error) => showError(errorText(error, "Couldn't update the plugin")),
    onSettled: refresh,
  });
  const remove = useMutation({
    mutationFn: () => parseResponse(pluginsClient[":id"].$delete({ param: { id: plugin.id } })),
    onSuccess: async () => {
      setRemoving(false);
      route.back();
      await refresh();
    },
    onError: (error) => showError(errorText(error, "Couldn't remove the plugin")),
  });
  const name = plugin.manifest?.name ?? plugin.id;
  return (
    <SettingsGroup>
      {plugin.sourceUrl ? (
        <SettingsRow
          label="Update"
          help={plugin.update ? <UpdateLine update={plugin.update} /> : plugin.sourceUrl}
        >
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => update.mutate()}
            disabled={update.isPending}
          >
            {update.isPending ? <DotLoader size="xs" label={null} /> : null}
            Update
          </button>
        </SettingsRow>
      ) : null}
      <SettingsRow label="Remove" help="Deletes the plugin, its settings, and its files.">
        <button type="button" className="btn btn-danger btn-sm" onClick={() => setRemoving(true)}>
          Remove
        </button>
      </SettingsRow>
      <ConfirmModal
        open={removing}
        title={`Remove ${name}?`}
        body="Its folder, settings, and files are deleted. Playlists it imported stay."
        confirmLabel="Remove"
        busyLabel="Removing…"
        tone="danger"
        busy={remove.isPending}
        onCancel={() => setRemoving(false)}
        onConfirm={() => remove.mutate()}
      />
    </SettingsGroup>
  );
}

function PluginDetail({ plugin }: { plugin: Plugin }) {
  const save = useSavePlugin(plugin);
  const { manifest } = plugin;
  if (!manifest)
    return (
      <SettingsPage title={plugin.id} back="Plugins">
        <SettingsNote tone="error">{plugin.error}</SettingsNote>
        <PluginManage plugin={plugin} />
      </SettingsPage>
    );
  return (
    <SettingsPage title={manifest.name} back="Plugins">
      {plugin.lastError ? (
        <SettingsNote tone="error">
          {plugin.lastError}
          {manifest.repository ? (
            <>
              {" "}
              <a
                className="settings-link"
                href={manifest.repository}
                target="_blank"
                rel="noreferrer"
              >
                Report it to the plugin
              </a>
            </>
          ) : null}
        </SettingsNote>
      ) : null}
      <SettingsGroup note={manifest.description}>
        <SettingsRow label="On" htmlFor={`plugin-${plugin.id}-enabled`}>
          <PillToggle
            id={`plugin-${plugin.id}-enabled`}
            aria-label="On"
            checked={plugin.enabled}
            onChange={(event) => save.mutate({ enabled: event.target.checked })}
          />
        </SettingsRow>
        {manifest.uses.length ? (
          <SettingsRow label="Uses">
            <span className="settings-row__value">{manifest.uses.join(", ")}</span>
          </SettingsRow>
        ) : null}
        <SettingsRow label="Version">
          <code className="settings-code">{manifest.version}</code>
        </SettingsRow>
        {manifest.repository ? (
          <SettingsRow label="Source">
            <a
              className="settings-link"
              href={manifest.repository}
              target="_blank"
              rel="noreferrer"
            >
              {manifest.repository.replace(/^https:\/\//, "")}
            </a>
          </SettingsRow>
        ) : null}
      </SettingsGroup>
      {plugin.capabilities.length ? (
        <SettingsGroup title="Adds">
          {plugin.capabilities.map((capability) => {
            const id = `plugin-${plugin.id}-${capability.key}`;
            return (
              <SettingsRow
                key={capability.key}
                label={capability.label}
                htmlFor={id}
                help={capability.kind}
              >
                <PillToggle
                  id={id}
                  aria-label={capability.label}
                  checked={capability.enabled}
                  onChange={(event) =>
                    save.mutate({ capabilities: { [capability.key]: event.target.checked } })
                  }
                />
              </SettingsRow>
            );
          })}
        </SettingsGroup>
      ) : null}
      {manifest.settings.length || manifest.test ? (
        <SettingsGroup title="Settings">
          {manifest.settings.map((setting) => (
            <SettingField
              key={setting.key}
              pluginId={plugin.id}
              value={save.settings[setting.key]}
              setting={setting}
              save={(value) => save.mutate({ settings: { [setting.key]: value } })}
            />
          ))}
          {manifest.test ? <PluginTest plugin={plugin} /> : null}
        </SettingsGroup>
      ) : null}
      {manifest.downloadSource ? (
        <SettingsAdvancedGroup>
          <SettingsRow
            label="Priority"
            htmlFor={`plugin-${plugin.id}-priority`}
            help="Sources with a lower number are searched first."
          >
            <SettingsCommitInput
              id={`plugin-${plugin.id}-priority`}
              type="number"
              min={1}
              max={1000}
              value={String(plugin.priority)}
              onCommit={(next) => {
                const priority = Math.round(Number(next));
                if (priority >= 1 && priority <= 1000) save.mutate({ priority });
              }}
            />
          </SettingsRow>
        </SettingsAdvancedGroup>
      ) : null}
      <PluginManage plugin={plugin} />
    </SettingsPage>
  );
}

function summarizeCapabilities(capabilities: CatalogEntry["capabilities"]) {
  const labels = new Set<string>();
  for (const capability of capabilities) {
    labels.add(
      capability.kind === "Download source"
        ? `Download source: ${capability.label}`
        : capability.kind,
    );
  }
  return [...labels].join(", ");
}

function InstallGroup({ list }: { list: PluginList }) {
  const refresh = useRefreshPlugins();
  const { showSuccess } = useToast();
  const [url, setUrl] = useState("");
  const [checked, setChecked] = useState<Inspected | null>(null);
  const [installed, setInstalled] = useState<string[]>([]);
  const inspect = useMutation({
    mutationFn: (link: string) =>
      parseResponse(pluginsClient.install.inspect.$post({ json: { url: link } })),
    onSuccess: (result) => {
      setChecked(result);
      setInstalled([]);
    },
  });
  const install = useMutation({
    mutationFn: ({ token, id }: { token: string; id: string }) =>
      parseResponse(pluginsClient.install.$post({ json: { token, ids: [id] } })),
    onSuccess: async ({ installed: [done] }) => {
      if (!done) return;
      setInstalled((ids) => [...ids, done.id]);
      showSuccess(`Installed ${done.id} ${done.version}. Turn it on to use it.`);
      await refresh();
    },
  });
  const failure = inspect.error ?? install.error;

  if (checked) {
    const close = () => {
      void pluginsClient.install[":token"].$delete({ param: { token: checked.token } });
      setChecked(null);
      setUrl("");
      install.reset();
    };
    return (
      <SettingsGroup title="Install from a link" note={url.replace(/^https:\/\//, "")}>
        {checked.plugins.map((found) => {
          const { manifest } = found;
          const busy = install.isPending && install.variables.id === manifest.id;
          const upToDate =
            installed.includes(manifest.id) || found.installedVersion === manifest.version;
          return (
            <SettingsRow
              key={manifest.id}
              label={`${manifest.name} ${manifest.version}`}
              help={<CapabilityList plugin={found} />}
            >
              {upToDate ? (
                <span className="settings-row__value">Installed</span>
              ) : (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => install.mutate({ token: checked.token, id: manifest.id })}
                  disabled={install.isPending}
                >
                  {busy ? <DotLoader size="xs" label={null} /> : null}
                  {found.installedVersion ? `Update from ${found.installedVersion}` : "Install"}
                </button>
              )}
            </SettingsRow>
          );
        })}
        {checked.problems.map((problem) => (
          <SettingsRow
            key={problem.folder}
            label={problem.folder}
            help={`Can't load: ${problem.error}`}
            tone="error"
          />
        ))}
        <SettingsActions
          status={
            install.error
              ? { tone: "error", message: errorText(install.error, "Couldn't install it") }
              : null
          }
        >
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={close}
            disabled={install.isPending}
          >
            Done
          </button>
        </SettingsActions>
      </SettingsGroup>
    );
  }

  return (
    <SettingsGroup
      title="Install from a link"
      note={
        <>
          Third-party plugins run on your server. Install only from authors you trust, or{" "}
          <a
            className="settings-link"
            href={COMMUNITY_PLUGINS_URL}
            target="_blank"
            rel="noreferrer"
          >
            browse community plugins
          </a>
          . You can also put a folder in <code className="settings-code">{list.folder}</code>.
        </>
      }
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (url.trim()) inspect.mutate(url);
        }}
      >
        <SettingsRow
          label="Link"
          htmlFor="plugin-install-url"
          help={failure ? errorText(failure, "Couldn't read the plugin") : undefined}
          tone={failure ? "error" : "default"}
        >
          <SettingsInput
            id="plugin-install-url"
            type="url"
            placeholder="https://github.com/owner/aurral-plugin"
            autoComplete="off"
            spellCheck={false}
            value={url}
            onChange={(event) => setUrl(event.target.value)}
          />
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={inspect.isPending || !url.trim()}
          >
            {inspect.isPending ? <DotLoader size="xs" label={null} /> : null}
            Check
          </button>
        </SettingsRow>
      </form>
    </SettingsGroup>
  );
}

const mcpUrl = () => new URL(`${API_BASE_URL}/mcp`, window.location.href).href;

const agentPrompt = (key: string) => `Build an Aurral plugin that ___.
Connect to the MCP server at ${mcpUrl()}
with the header Authorization: Bearer ${key}
Read plugin_docs first. Test with test_plugin until it passes.`;

function AgentGroup() {
  const queryClient = useQueryClient();
  const { showSuccess, showError } = useToast();
  const keys = useQuery({
    queryKey: queryKeys.pluginDevKeys,
    queryFn: ({ signal }) =>
      parseResponse(pluginsClient["dev-keys"].$get({}, { init: { signal } })),
  });
  const refreshKeys = () => queryClient.invalidateQueries({ queryKey: queryKeys.pluginDevKeys });
  const [prompt, setPrompt] = useState<string | null>(null);
  const copy = useMutation({
    mutationFn: async () => {
      const { key } = await parseResponse(pluginsClient["dev-keys"].$post());
      const text = agentPrompt(key);
      const copied = await copyText(text);
      setPrompt(copied ? null : text);
      return copied;
    },
    onSuccess: (copied) => {
      if (copied) showSuccess("Prompt copied. Paste it into your agent.");
    },
    onError: (error) => showError(errorText(error, "Couldn't create a developer key")),
    onSettled: refreshKeys,
  });
  const revoke = useMutation({
    mutationFn: (keyId: number) =>
      parseResponse(
        pluginsClient["dev-keys"][":keyId"].$delete({ param: { keyId: String(keyId) } }),
      ),
    onSettled: refreshKeys,
  });
  return (
    <SettingsGroup
      title="Build with an agent"
      note="Tell your agent what you want. It builds and tests the plugin in this Aurral, and you turn it on when it's ready."
    >
      <SettingsRow label="Developer key" help="Expires in 24 hours.">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={() => copy.mutate()}
          disabled={copy.isPending}
        >
          {copy.isPending ? <DotLoader size="xs" label={null} /> : null}
          Copy prompt
        </button>
      </SettingsRow>
      {prompt ? (
        <SettingsRow
          label="Prompt"
          help="Your browser didn't allow copying. Copy this into your agent."
          stack
        >
          <SettingsTextarea
            readOnly
            rows={4}
            value={prompt}
            aria-label="Agent prompt"
            onFocus={(event) => event.currentTarget.select()}
          />
        </SettingsRow>
      ) : null}
      {(keys.data?.keys ?? []).map((key) => (
        <SettingsRow
          key={key.id}
          label={<code className="settings-code">aurral_dev_…{key.hint}</code>}
          help={
            key.lastUsedAt
              ? `Used ${formatRelativeTime(new Date(key.lastUsedAt))}`
              : `Expires ${formatRelativeTime(new Date(key.expiresAt))}`
          }
        >
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => revoke.mutate(key.id)}
            disabled={revoke.isPending}
          >
            Revoke
          </button>
        </SettingsRow>
      ))}
    </SettingsGroup>
  );
}

function SafeModeGroup({ list }: { list: PluginList }) {
  const refresh = useRefreshPlugins();
  const { showError } = useToast();
  const toggle = useMutation({
    mutationFn: (enabled: boolean) =>
      parseResponse(pluginsClient["safe-mode"].$put({ json: { enabled } })),
    onSettled: refresh,
    onError: () => showError("Couldn't change safe mode"),
  });
  return (
    <SettingsGroup title="Safe mode">
      <SettingsRow
        label="Safe mode"
        htmlFor="plugins-safe-mode"
        help={
          list.safeModeForced
            ? "AURRAL_SAFE_MODE is set, so no plugin runs."
            : "Runs Aurral with every plugin off. Try it before reporting a bug."
        }
      >
        <PillToggle
          id="plugins-safe-mode"
          aria-label="Safe mode"
          checked={list.safeMode}
          disabled={list.safeModeForced}
          onChange={(event) => toggle.mutate(event.target.checked)}
        />
      </SettingsRow>
    </SettingsGroup>
  );
}

function toneSuffix(tone: string) {
  if (tone === "muted") return "--muted";
  if (tone === "error") return "--error";
  return "";
}

function PluginTileFooter({
  plugin,
  busy,
  updatingAny,
  statusLabel,
  statusClass,
  onUpdate,
}: {
  plugin: Plugin;
  busy: boolean;
  updatingAny: boolean;
  statusLabel: ReactNode;
  statusClass: string;
  onUpdate: () => void;
}) {
  return (
    <div className="plugin-tile__foot">
      {plugin.update ? (
        <button
          type="button"
          className="btn btn-secondary btn-sm plugins-btn-warn"
          onClick={onUpdate}
          disabled={updatingAny}
        >
          {busy ? <DotLoader size="xs" label={null} /> : null}
          Update
        </button>
      ) : (
        <span className={statusClass}>{statusLabel}</span>
      )}
      <SettingsLink to={`plugins/${plugin.id}`} className="btn btn-secondary btn-sm">
        Settings
      </SettingsLink>
    </div>
  );
}

function pluginTileClasses(tone: string | undefined, hasError: boolean) {
  const suffix = toneSuffix(tone ?? "on");
  return {
    dotClass: suffix ? `plugin-status-dot plugin-status-dot${suffix}` : "plugin-status-dot",
    statusClass: suffix
      ? `plugin-tile__status plugin-tile__status${suffix}`
      : "plugin-tile__status",
    descClass: hasError ? "plugin-tile__desc plugin-tile__desc--error" : "plugin-tile__desc",
  };
}

function InstalledPluginTile({
  plugin,
  busy,
  updatingAny,
  onUpdate,
}: {
  plugin: Plugin;
  busy: boolean;
  updatingAny: boolean;
  onUpdate: () => void;
}) {
  const status = pluginStatus(plugin);
  const { dotClass, statusClass, descClass } = pluginTileClasses(
    status.tone,
    Boolean(plugin.error),
  );
  const manifest = plugin.manifest;
  const description = manifest?.description ?? plugin.error ?? "No description.";

  return (
    <article className="plugin-tile">
      <div className="plugin-tile__top">
        <span className="plugin-tile__name">
          <span className={dotClass} aria-hidden="true" />
          <span className="plugin-tile__name-text">{manifest?.name ?? plugin.id}</span>
        </span>
        {manifest?.version ? (
          <span className="plugin-tile__version">{manifest.version}</span>
        ) : null}
      </div>
      <p className={descClass}>{description}</p>
      {plugin.update ? (
        <p className="plugin-tile__update">
          <UpdateLine update={plugin.update} />
        </p>
      ) : null}
      <PluginTileFooter
        plugin={plugin}
        busy={busy}
        updatingAny={updatingAny}
        statusLabel={status.label}
        statusClass={statusClass}
        onUpdate={onUpdate}
      />
    </article>
  );
}

function summarizeBulkUpdateAdds(plugins: Plugin[]) {
  return plugins
    .filter((plugin) => (plugin.update?.adds.length ?? 0) > 0)
    .map((plugin) => {
      const name = plugin.manifest?.name ?? plugin.id;
      const adds = (plugin.update?.adds ?? [])
        .map((capability) => `${capability.kind}: ${capability.label}`)
        .join(", ");
      return `${name} (${plugin.update?.version ?? ""}) adds ${adds}`;
    });
}

function InstalledGrid({ list }: { list: PluginList }) {
  const refresh = useRefreshPlugins();
  const { showSuccess, showError } = useToast();
  const [confirmingBulkUpdate, setConfirmingBulkUpdate] = useState(false);
  const pending = list.plugins.filter((plugin) => plugin.update).length;
  const bulkAdditions = summarizeBulkUpdateAdds(list.plugins);
  const updateAll = useMutation({
    mutationFn: () => parseResponse(pluginsClient.updates.$post()),
    onSuccess: ({ installed }) => {
      setConfirmingBulkUpdate(false);
      showSuccess(
        installed.length === 1 ? "Updated 1 plugin" : `Updated ${installed.length} plugins`,
      );
    },
    onError: (error) => showError(errorText(error, "Couldn't update the plugins")),
    onSettled: refresh,
  });
  const updateOne = useMutation({
    mutationFn: (id: string) => parseResponse(pluginsClient[":id"].update.$post({ param: { id } })),
    onSuccess: ({ installed: [updated] }) =>
      showSuccess(updated ? `Updated ${updated.id} to ${updated.version}` : "Updated"),
    onError: (error) => showError(errorText(error, "Couldn't update the plugin")),
    onSettled: refresh,
  });
  const checkedNote =
    list.updatesCheckedAt && list.plugins.some((plugin) => plugin.sourceUrl)
      ? `Checked ${formatRelativeTime(new Date(list.updatesCheckedAt))}`
      : null;

  const startBulkUpdate = () => {
    if (bulkAdditions.length > 0) {
      setConfirmingBulkUpdate(true);
      return;
    }
    updateAll.mutate();
  };

  return (
    <SettingsGroup
      title="Installed"
      bare
      actions={
        <>
          {checkedNote ? <span className="plugins-group-meta">{checkedNote}</span> : null}
          {pending ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm plugins-btn-warn"
              onClick={startBulkUpdate}
              disabled={updateAll.isPending || updateOne.isPending}
            >
              {updateAll.isPending ? <DotLoader size="xs" label={null} /> : null}
              Update {pending}
            </button>
          ) : null}
        </>
      }
    >
      <div className="plugins-grid plugins-grid--installed">
        {list.plugins.map((plugin) => (
          <InstalledPluginTile
            key={plugin.id}
            plugin={plugin}
            busy={updateOne.isPending && updateOne.variables === plugin.id}
            updatingAny={updateOne.isPending || updateAll.isPending}
            onUpdate={() => updateOne.mutate(plugin.id)}
          />
        ))}
      </div>
      <ConfirmModal
        open={confirmingBulkUpdate}
        title={`Update ${pending} ${pending === 1 ? "plugin" : "plugins"}?`}
        body={`New capabilities in this update: ${bulkAdditions.join("; ")}.`}
        confirmLabel={`Update ${pending}`}
        busyLabel="Updating…"
        busy={updateAll.isPending}
        onCancel={() => setConfirmingBulkUpdate(false)}
        onConfirm={() => updateAll.mutate()}
      />
    </SettingsGroup>
  );
}

function AvailableGrid({ installedIds }: { installedIds: Set<string> }) {
  const refresh = useRefreshPlugins();
  const { showSuccess, showError } = useToast();
  const catalog = useQuery({
    queryKey: queryKeys.pluginCatalog,
    queryFn: ({ signal }) => parseResponse(pluginsClient.catalog.$get({}, { init: { signal } })),
    staleTime: 10 * 60_000,
  });
  const install = useMutation({
    mutationFn: (id: string) =>
      parseResponse(pluginsClient.catalog.install.$post({ json: { id } })),
    onSuccess: async ({ installed: [done] }) => {
      if (done) showSuccess(`Installed ${done.id} ${done.version}. Turn it on to use it.`);
      await refresh();
    },
    onError: (error) => showError(errorText(error, "Couldn't install the plugin")),
  });

  if (catalog.isPending) {
    return (
      <SettingsGroup
        title="Available"
        bare
        actions={<span className="plugins-group-meta">Official plugins</span>}
      >
        <div className="plugins-grid plugins-grid--catalog" aria-busy="true">
          <div className="plugin-tile plugin-tile--placeholder" />
          <div className="plugin-tile plugin-tile--placeholder" />
        </div>
      </SettingsGroup>
    );
  }

  if (catalog.isError) {
    return (
      <SettingsGroup
        title="Available"
        bare
        actions={<span className="plugins-group-meta">Official plugins</span>}
      >
        <div className="plugins-catalog-notice" role="alert">
          <AlertCircle aria-hidden="true" />
          <span>Couldn&apos;t load official plugins.</span>
          <button type="button" className="settings-link" onClick={() => void catalog.refetch()}>
            Try again
          </button>
        </div>
      </SettingsGroup>
    );
  }

  const available = catalog.data.plugins.filter((entry) => !installedIds.has(entry.manifest.id));
  if (!available.length) return null;

  return (
    <SettingsGroup
      title="Available"
      bare
      actions={<span className="plugins-group-meta">Official plugins</span>}
    >
      <div className="plugins-grid plugins-grid--catalog">
        {available.map((entry) => {
          const { manifest } = entry;
          const busy = install.isPending && install.variables === manifest.id;
          const summary = summarizeCapabilities(entry.capabilities);
          return (
            <article key={manifest.id} className="plugin-tile">
              <div className="plugin-tile__top">
                <span className="plugin-tile__name">
                  <span className="plugin-tile__name-text">{manifest.name}</span>
                </span>
                <span className="plugin-tile__version">{manifest.version}</span>
              </div>
              {manifest.description ? (
                <p className="plugin-tile__desc">{manifest.description}</p>
              ) : null}
              <div className="plugin-tile__foot">
                <span className="plugin-tile__cap">{summary || manifest.uses.join(", ")}</span>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => install.mutate(manifest.id)}
                  disabled={install.isPending}
                >
                  {busy ? <DotLoader size="xs" label={null} /> : null}
                  Install
                </button>
              </div>
            </article>
          );
        })}
      </div>
    </SettingsGroup>
  );
}

export function PluginsSection() {
  const item = useSettingsItem();
  const plugins = usePlugins();
  const list = plugins.data;
  const [linkOpen, setLinkOpen] = useState(false);
  const active = item ? list?.plugins.find((plugin) => plugin.id === item) : undefined;

  if (active) return <PluginDetail key={active.id} plugin={active} />;

  const installedIds = new Set((list?.plugins ?? []).map((plugin) => plugin.id));

  return (
    <SettingsPage
      title="Plugins"
      actions={
        <div className="plugins-bar-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            aria-expanded={linkOpen}
            onClick={() => setLinkOpen((open) => !open)}
          >
            Install from link
          </button>
          <a
            className="btn btn-ghost btn-sm plugins-bar-actions__community"
            href={COMMUNITY_PLUGINS_URL}
            target="_blank"
            rel="noreferrer"
          >
            Community
            <ExternalLink aria-hidden="true" />
          </a>
        </div>
      }
    >
      {plugins.isError ? (
        <SettingsNote tone="warning">
          Couldn&apos;t load plugins. Refresh the page to retry.
        </SettingsNote>
      ) : null}
      {list ? (
        <>
          {list.safeMode ? (
            <SettingsNote tone="warning">Safe mode is on. No plugin runs.</SettingsNote>
          ) : null}
          {linkOpen ? <InstallGroup list={list} /> : null}
          {list.plugins.length ? <InstalledGrid list={list} /> : null}
          <AvailableGrid installedIds={installedIds} />
          <AgentGroup />
          <SafeModeGroup list={list} />
        </>
      ) : null}
    </SettingsPage>
  );
}
