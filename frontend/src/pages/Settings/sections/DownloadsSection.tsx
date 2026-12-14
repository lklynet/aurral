import "./downloads.css";
import StatePanel from "../../../components/StatePanel";
import { DotLoader } from "../../../components/DotLoader";
import { useServerSettings } from "../SettingsProviders";
import { useSettingsRoute } from "../../../navigation/settingsRoute";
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
import { PathMappingDetail, PathMappingsTable, resolveMappingItem } from "./downloads/PathMappings";
import { pluginStatus } from "./PluginsSection";
import { usePlugins } from "../settingsIndicators";
import { DownloadSourceList, type DownloadSourceRow } from "./downloads/DownloadSources";
import { ManagedSlskdPrompt, SlskdDetail, useManagedSlskd } from "./downloads/SlskdDetail";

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
  managedSlskdAvailable,
  mapping,
}: {
  item: string | null;
  activeClient: DownloadClientDefinition | undefined;
  availableClients: DownloadClientDefinition[] | null;
  managedSlskdAvailable: boolean;
  mapping: { index: number | null } | null;
}) {
  if (activeClient?.key === "slskd") {
    return <SlskdDetail key={activeClient.key} definition={activeClient} />;
  }
  if (activeClient) {
    return <DownloadClientDetail key={activeClient.key} definition={activeClient} />;
  }
  if (item === "add-client" && availableClients) {
    return (
      <AddDownloadClient
        available={availableClients}
        managedSlskdAvailable={managedSlskdAvailable}
      />
    );
  }
  if (item === "prowlarr") return <ProwlarrDetail />;
  if (item === "quality") return <QualityProfileDetail />;
  if (mapping) return <PathMappingDetail key={item} index={mapping.index} />;
  return null;
}

export function DownloadsSection() {
  const data = useServerSettings();
  const { settings, downloadClientSettings, health } = data;
  const item = useSettingsItem();
  const route = useSettingsRoute();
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
  const managedSlskd = useManagedSlskd().data;
  const slskdEnabled = enabledClients.some((definition) => definition.key === "slskd");
  const onlyYtdlp = sources.length === 1 && sources[0]?.id === "ytdlp";

  const subpage = resolveDownloadsSubpage({
    item,
    activeClient,
    availableClients: downloadClientSettings ? availableClients : null,
    managedSlskdAvailable: managedSlskd?.supported === true,
    mapping,
  });
  if (subpage) return subpage;
  if (!downloadClientSettings)
    return (
      <SettingsPage title="Downloads">
        {data.clientsLoading ? (
          <p className="settings-loading">
            <DotLoader size="sm" label={null} /> Loading download clients…
          </p>
        ) : (
          <StatePanel
            role="alert"
            title="Couldn’t load download clients"
            onRetry={() => data.retryClients()}
          />
        )}
      </SettingsPage>
    );

  let clientsNote: string | undefined;
  if (sources.length === 0) {
    clientsNote = "No clients are on.";
  } else if (sources.length > 1) {
    clientsNote = "Aurral tries them top to bottom.";
  }

  return (
    <SettingsPage title="Downloads">
      <SettingsGroup
        title="Download clients"
        note={clientsNote}
        actions={
          availableClients.length > 0 ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => route.open("downloads/add-client")}
            >
              Add client
            </button>
          ) : null
        }
      >
        <DownloadSourceList rows={sources} />
      </SettingsGroup>
      <ManagedSlskdPrompt onlyYtdlp={onlyYtdlp} slskdEnabled={slskdEnabled} />
      <SettingsGroup title="Indexers">
        <SettingsServiceRow
          to="downloads/prowlarr"
          name="Prowlarr"
          status={prowlarrServiceStatus(data)}
        />
      </SettingsGroup>
      <QualityGroup />
      <SettingsGroup
        title="Remote path mappings"
        note="Only needed when a download client sees your files at a different path than Aurral."
        actions={
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => route.open("downloads/mapping")}
          >
            Add mapping
          </button>
        }
      >
        <PathMappingsTable />
      </SettingsGroup>
    </SettingsPage>
  );
}
