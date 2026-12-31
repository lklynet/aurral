import { useState, type FormEvent } from "react";
import DownloadFolderField from "../../../../components/DownloadFolderField";
import { Pencil, Trash2 } from "../../../../components/icons";
import TooltipButton from "../../../../components/TooltipButton";
import { SettingsInput } from "../../components/SettingsField";
import { Select } from "../../../../components/Select";
import { useServerSettings, useSettingsForm } from "../../SettingsProviders";
import { SettingsLink, useSettingsRoute } from "../../../../navigation/settingsRoute";
import { SettingsActions, SettingsGroup, SettingsPage, SettingsRow } from "../../SettingsLayout";

type ServerSettings = ReturnType<typeof useServerSettings>;
type PathMapping = ReturnType<typeof readPathMappings>[number];

const PATH_MAPPING_SOURCE_OPTIONS = [
  { value: "all", label: "All sources" },
  { value: "slskd", label: "slskd" },
  { value: "nzbget", label: "NZBGet" },
  { value: "sabnzbd", label: "SABnzbd" },
  { value: "qbittorrent", label: "qBittorrent" },
  { value: "deemix", label: "deemix" },
];

function coercePathMappings(value: ServerSettings["settings"]["pathMappings"]) {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => ({
    source: entry.source || "all",
    remote: String(entry.remote || "").trim(),
    local: String(entry.local || "").trim(),
  }));
}

export const readPathMappings = (settings: ServerSettings["settings"]) =>
  coercePathMappings(settings.pathMappings).filter((entry) => entry.remote || entry.local);

const sourceLabel = (source: string) =>
  PATH_MAPPING_SOURCE_OPTIONS.find((option) => option.value === source)?.label || source;

// A mapping can belong to a source that isn't offered here, such as one still moving to its
// plugin. It has to keep that source when it's edited.
const sourceOptions = (source: string) =>
  PATH_MAPPING_SOURCE_OPTIONS.some((option) => option.value === source)
    ? PATH_MAPPING_SOURCE_OPTIONS
    : [...PATH_MAPPING_SOURCE_OPTIONS, { value: source, label: source }];

export function resolveMappingItem(settings: ServerSettings["settings"], item: string | null) {
  if (item === "mapping") return { index: null };
  const match = item?.match(/^mapping-(\d+)$/);
  const index = match ? Number(match[1]) : -1;
  return index >= 0 && index < readPathMappings(settings).length ? { index } : null;
}

export function PathMappingsPage() {
  const { settings, handleSaveSettings, saving } = useServerSettings();
  const route = useSettingsRoute();
  const mappings = readPathMappings(settings);

  return (
    <SettingsPage title="Remote path mappings" back="Downloads">
      <SettingsGroup
        title="Saved mappings"
        note="Add a mapping when a source sees the same files at a different path than Aurral."
        actions={
          <SettingsLink to="downloads/mapping" className="btn btn-secondary btn-sm">
            Add mapping
          </SettingsLink>
        }
      >
        {mappings.map((mapping, index) => (
          <SettingsRow
            key={`${mapping.source}-${mapping.remote}-${index}`}
            label={sourceLabel(mapping.source)}
            help={
              <>
                <code className="settings-code">{mapping.remote}</code>
                {" → "}
                <code className="settings-code">{mapping.local}</code>
              </>
            }
          >
            <TooltipButton
              label="Edit mapping"
              className="btn btn-ghost btn-icon btn-sm"
              onClick={() => route.open(`downloads/mapping-${index}`)}
            >
              <Pencil aria-hidden="true" />
            </TooltipButton>
            <TooltipButton
              label="Delete mapping"
              className="btn btn-ghost btn-icon btn-sm"
              disabled={saving}
              onClick={() =>
                void handleSaveSettings({
                  ...settings,
                  pathMappings: mappings.filter((_entry, entryIndex) => entryIndex !== index),
                })
              }
            >
              <Trash2 aria-hidden="true" />
            </TooltipButton>
          </SettingsRow>
        ))}
      </SettingsGroup>
    </SettingsPage>
  );
}

export function PathMappingDetail({ index }: { index: number | null }) {
  const { settings } = useServerSettings();
  const form = useSettingsForm();
  const route = useSettingsRoute();
  const mappings = readPathMappings(settings);
  const existing = index === null ? undefined : mappings[index];
  const [draft, setDraft] = useState(() => existing ?? { source: "all", remote: "", local: "" });
  const [incomplete, setIncomplete] = useState(false);

  const edit = (patch: Partial<PathMapping>) => {
    setIncomplete(false);
    setDraft((current) => ({ ...current, ...patch }));
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const mapping = {
      source: draft.source,
      remote: draft.remote.trim(),
      local: draft.local.trim(),
    };
    if (!mapping.remote || !mapping.local) {
      setIncomplete(true);
      return;
    }
    form.save({
      ...settings,
      pathMappings:
        index === null
          ? [...mappings, mapping]
          : mappings.map((entry, entryIndex) => (entryIndex === index ? mapping : entry)),
    });
  };

  return (
    <SettingsPage
      title={index === null ? "Add mapping" : "Edit mapping"}
      back="Remote path mappings"
    >
      <SettingsGroup>
        <form onSubmit={submit} inert={form.saving}>
          <SettingsRow label="Applies to" htmlFor="path-mapping-source">
            <Select
              id="path-mapping-source"
              value={draft.source}
              onChange={(source) => edit({ source })}
              options={sourceOptions(existing?.source ?? "all")}
            />
          </SettingsRow>
          <SettingsRow
            label="Remote path"
            htmlFor="path-mapping-remote"
            help="The path the other app reports."
          >
            <SettingsInput
              id="path-mapping-remote"
              autoComplete="off"
              spellCheck={false}
              placeholder="/data/media/music"
              value={draft.remote}
              onChange={(event) => edit({ remote: event.target.value })}
            />
          </SettingsRow>
          <SettingsRow
            label="Local path"
            htmlFor="path-mapping-local"
            help="The same folder as Aurral sees it."
          >
            <DownloadFolderField
              id="path-mapping-local"
              value={draft.local}
              suggestFolder={false}
              createOnConfirm={false}
              onChange={(local) => edit({ local })}
            />
          </SettingsRow>
          <SettingsActions
            status={incomplete ? { tone: "error", message: "Enter both paths." } : form.error}
          >
            <button type="submit" className="btn btn-primary btn-sm">
              {index === null ? "Add mapping" : "Save"}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={route.back}>
              Cancel
            </button>
          </SettingsActions>
        </form>
      </SettingsGroup>
    </SettingsPage>
  );
}
