import "./downloads.css";
import StatePanel from "../../../components/StatePanel";
import { DotLoader } from "../../../components/DotLoader";
import { useServerSettings } from "../SettingsProviders";
import { ChevronRight, Plus } from "../../../components/icons";
import { SettingsLink } from "../../../navigation/settingsRoute";
import { providerStatus } from "../utils/serviceStatus";
import {
  SettingsGroup,
  SettingsPage,
  SettingsServiceRow,
  useSettingsItem,
} from "../SettingsLayout";
import {
  AddDownloadClient,
  DownloadClientDetail,
  clientConfig,
  isClientConfigured,
  isClientEnabled,
  type DownloadClientDefinition,
} from "./downloads/DownloadClients";
import { ProwlarrDetail, prowlarrServiceStatus } from "./downloads/ProwlarrDetail";
import { QualityGroup, QualityProfileDetail } from "./downloads/QualityProfileDetail";
import {
  PathMappingDetail,
  PathMappingsPage,
  readPathMappings,
  resolveMappingItem,
} from "./downloads/PathMappings";
import { pluginStatus } from "./PluginsSection";
import { usePlugins } from "../settingsIndicators";
import { DownloadSourceList, type DownloadSourceRow } from "./downloads/DownloadSources";
import { SlskdDetail } from "./downloads/SlskdDetail";

const SOURCE_IDS: Partial<Record<string, string>> = { nzbget: "usenet", sabnzbd: "usenet" };
const sourceId = (row: DownloadSourceRow) =>
  "client" in row ? (SOURCE_IDS[row.client.key] ?? row.id) : row.id;

function buildDownloadSources(
  enabledClients: DownloadClientDefinition[],
  settings: ReturnType<typeof useServerSettings>["settings"],
  health: ReturnType<typeof useServerSettings>["health"],
  pluginList: ReturnType<typeof usePlugins>["data"],
): DownloadSourceRow[] {
  const pluginSources = pluginList?.safeMode
    ? []
    : (pluginList?.plugins ?? []).filter(
        (plugin) => plugin.enabled && plugin.manifest?.downloadSource,
      );
  return [
    ...enabledClients.map((definition) => {
      const config = clientConfig(settings, definition);
      return {
        id: definition.key,
        name: definition.label,
        to: `downloads/${definition.key}`,
        status: providerStatus(true, isClientConfigured(definition, config, health)),
        priority: Number(config.priority ?? definition.defaults.priority),
        client: definition,
      };
    }),
    ...pluginSources.map((plugin) => ({
      id: `plugin:${plugin.id}`,
      name: plugin.manifest?.name ?? plugin.id,
      to: `plugins/${plugin.id}`,
      status: pluginStatus(plugin),
      priority: plugin.priority,
      plugin: plugin.id,
    })),
  ].sort(
    (left, right) =>
      left.priority - right.priority || sourceId(left).localeCompare(sourceId(right)),
  );
}

export function resolveDownloadsSubpage({
  item,
  activeClient,
  availableClients,
  mapping,
}: {
  item: string | null;
  activeClient: DownloadClientDefinition | undefined;
  availableClients: DownloadClientDefinition[] | null;
  mapping: { index: number | null } | null;
}) {
  if (activeClient?.key === "slskd") {
    return <SlskdDetail key={activeClient.key} definition={activeClient} />;
  }
  if (activeClient) {
    return <DownloadClientDetail key={activeClient.key} definition={activeClient} />;
  }
  if (item === "add-client" && availableClients) {
    return <AddDownloadClient available={availableClients} />;
  }
  if (item === "mappings") return <PathMappingsPage />;
  if (item === "prowlarr") return <ProwlarrDetail />;
  if (item === "quality") return <QualityProfileDetail />;
  if (mapping) return <PathMappingDetail key={item} index={mapping.index} />;
  return null;
}

export function DownloadsSection() {
  const data = useServerSettings();
  const { settings, downloadClientSettings, health } = data;
  const item = useSettingsItem();
  const clients: DownloadClientDefinition[] = downloadClientSettings
    ? Object.values(downloadClientSettings)
    : [];
  const enabledClients = clients.filter((definition) =>
    isClientEnabled(definition, clientConfig(settings, definition)),
  );
  const availableClients = clients.filter((definition) => !enabledClients.includes(definition));
  const pluginList = usePlugins().data;
  const sources = buildDownloadSources(enabledClients, settings, health, pluginList);
  const activeClient = clients.find((definition) => definition.key === item);
  const mapping = resolveMappingItem(settings, item);
  const onlyYtdlp = sources.length === 1 && sources[0]?.id === "ytdlp";

  const subpage = resolveDownloadsSubpage({
    item,
    activeClient,
    availableClients: downloadClientSettings ? availableClients : null,
    mapping,
  });
  if (subpage) return subpage;
  if (!downloadClientSettings)
    return (
      <SettingsPage title="Downloads">
        {data.clientsLoading ? (
          <p className="settings-loading">
            <DotLoader size="sm" label={null} /> Loading download sources…
          </p>
        ) : (
          <StatePanel
            role="alert"
            title="Couldn’t load download sources"
            onRetry={() => data.retryClients()}
          />
        )}
      </SettingsPage>
    );

  return (
    <SettingsPage title="Downloads">
      <SettingsGroup
        title="Download sources"
        note={sources.length > 1 ? "Aurral tries these in order." : undefined}
        actions={sources.length > 0 && availableClients.length > 0 ? <AddSourceLink /> : null}
      >
        {sources.length ? (
          <DownloadSourceList rows={sources} />
        ) : (
          <StatePanel
            title="No download sources"
            message="Add a source to start downloading music."
          >
            <AddSourceLink primary />
          </StatePanel>
        )}
      </SettingsGroup>
      <QualityGroup onlyYtdlp={onlyYtdlp} />
      <Connections sources={sources} />
    </SettingsPage>
  );
}

function AddSourceLink({ primary = false }: { primary?: boolean }) {
  return (
    <SettingsLink
      to="downloads/add-client"
      className={`downloads-add-source btn btn-sm ${primary ? "btn-primary" : "btn-secondary"}`}
    >
      <Plus aria-hidden="true" /> Add source
    </SettingsLink>
  );
}

function Connections({ sources }: { sources: DownloadSourceRow[] }) {
  const data = useServerSettings();
  const { prowlarr } = data.settings.integrations;
  const count = readPathMappings(data.settings).length;
  const links = (
    <SettingsGroup title="Connections">
      <SettingsServiceRow
        to="downloads/prowlarr"
        name="Prowlarr"
        status={prowlarrServiceStatus(data)}
      />
      <SettingsServiceRow
        to="downloads/mappings"
        name="Remote path mappings"
        status={{ label: count ? `${count} saved` : "None" }}
      />
    </SettingsGroup>
  );
  if (
    count ||
    prowlarr.enabled ||
    prowlarr.url ||
    prowlarr.apiKey ||
    Object.keys(prowlarr.indexers).length ||
    sources.some((source) => source.id !== "ytdlp")
  )
    return links;
  return (
    <details className="downloads-connections">
      <summary className="btn btn-ghost btn-sm">
        <ChevronRight aria-hidden="true" /> Indexers and remote paths
      </summary>
      {links}
    </details>
  );
}
