import { useState, type ComponentProps } from "react";
import { parseResponse, type InferResponseType } from "hono/client";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Plus } from "../../../components/icons";
import { ConfirmModal } from "../../../components/ConfirmModal";
import DownloadFolderField from "../../../components/DownloadFolderField";
import { DotLoader } from "../../../components/DotLoader";
import PillToggle from "../../../components/PillToggle";
import { SettingsLink, useSettingsRoute } from "../../../navigation/settingsRoute";
import { useAuth } from "../../../contexts/AuthContext";
import { LibraryChoice } from "../components/LibraryChoice";
import {
  ACTIVE_LIBRARY_FILE_STATUSES,
  refreshLibraryFiles,
  useLibraryFileOperation,
  useLibraryFiles,
  useReadOnlyFolders,
} from "../../../hooks/useLibraryFileOperation.ts";
import { libraryFilesClient } from "../../../utils/api/clients/libraryFiles.ts";
import { settingsClient } from "../../../utils/api/clients/settings.ts";
import { queryKeys } from "../../../queryClient.ts";
import LibraryFileOperation from "../components/LibraryFileOperation";
import { FriendLibrariesGroup, FriendLibrariesRow } from "./FriendLibrariesGroup";
import { DefaultRulesPage, MonitoringGroup, RemovedMonitoringPage } from "./MonitoringSection";
import { Select } from "../../../components/Select";
import { useServerSettings } from "../SettingsProviders";
import {
  SettingsActions,
  SettingsGroup,
  SettingsNote,
  SettingsPage,
  SettingsRow,
  SettingsServiceRow,
  useSettingsItem,
} from "../SettingsLayout";
import "./library.css";
import { readApiError } from "../../../utils/api/errors.ts";

type FileOperation = ComponentProps<typeof LibraryFileOperation>["operation"];
type ReadOnlyFolder = InferResponseType<
  (typeof libraryFilesClient.files)["read-only-folders"]["$get"],
  200
>["folders"][number];

const MODE_HELP = {
  move: "Move files and remove empty source folders.",
  keep: "Use hard links when possible and copy otherwise.",
};

const MONITOR_HELP = {
  none: "No automatic upgrades. Enable monitoring later in Library.",
  tracks: "Upgrade tracks if automatic upgrades are on.",
  albums:
    "Download missing album tracks and upgrade imported tracks when automatic upgrades are on.",
};

const OUTSIDE_LIBRARY_FOLDER = "Choose a folder outside the Library folder.";

const errorMessage = (error: unknown, fallback: string) => {
  const failure = readApiError(error);
  return failure.message || failure.text || fallback;
};

const countLabel = (count: number, word: string) =>
  `${count.toLocaleString()} ${word}${count === 1 ? "" : "s"}`;

function folderStatus(folder: ReadOnlyFolder, scanning: boolean) {
  if (!folder.readable) return { text: "Aurral cannot read this folder.", warning: true };
  if (scanning && folder.tracks === 0) return { text: "Scanning…" };
  const tracks = countLabel(folder.tracks, "track");
  return {
    text: folder.insideLibraryFolder
      ? `${tracks} · Inside the Library folder`
      : `${tracks} · Files stay untouched`,
  };
}

function LibraryFolderGroup() {
  const { settings, updateSettings } = useServerSettings();
  return (
    <SettingsGroup>
      <SettingsRow
        stack
        label="Path"
        htmlFor="library-download-folder"
        help="Stores downloads, imports and flow tracks."
      >
        <DownloadFolderField
          id="library-download-folder"
          value={settings.downloadFolderPath || ""}
          autoApplySuggestion={false}
          onChange={(downloadFolderPath: string) =>
            updateSettings({ ...settings, downloadFolderPath })
          }
        />
      </SettingsRow>
    </SettingsGroup>
  );
}

function PlaylistFilesGroup() {
  const query = useQuery({
    queryKey: queryKeys.playlistFileSettings,
    queryFn: ({ signal }) =>
      parseResponse(settingsClient["playlist-files"].$get({}, { init: { signal } })),
  });
  if (query.isError) {
    return (
      <SettingsGroup>
        <SettingsNote tone="warning">
          Couldn&apos;t load playlist files.{" "}
          <button type="button" className="settings-link" onClick={() => query.refetch()}>
            Try again
          </button>
        </SettingsNote>
      </SettingsGroup>
    );
  }
  if (!query.data) return <SettingsNote>Loading playlist files…</SettingsNote>;
  return (
    <SettingsGroup note="M3U files for every flow and playlist. Media servers that scan this folder pick them up.">
      <SettingsRow label="Folder">
        <code className="settings-code">{query.data.folder}</code>
      </SettingsRow>
    </SettingsGroup>
  );
}

function FoldersGroup() {
  const { settings, showError } = useServerSettings();
  const query = useReadOnlyFolders();
  const [removing, setRemoving] = useState<ReadOnlyFolder | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);

  const remove = async () => {
    if (!removing) return;
    setRemoveBusy(true);
    try {
      await parseResponse(
        libraryFilesClient.files["read-only-folders"].$delete({ json: { path: removing.path } }),
      );
      setRemoving(null);
      await refreshLibraryFiles();
    } catch (error) {
      showError(errorMessage(error, "Aurral could not remove this folder. Nothing was changed."));
    } finally {
      setRemoveBusy(false);
    }
  };

  return (
    <>
      <SettingsGroup
        title="Folders"
        actions={
          <SettingsLink to="library/add-folder" className="btn btn-ghost btn-sm">
            <Plus aria-hidden="true" /> Add read-only
          </SettingsLink>
        }
      >
        <SettingsServiceRow
          to="library/folder"
          name="Library folder"
          detail="Aurral manages these files."
          status={{
            label: (
              <code className="settings-code library-folder__path">
                {settings.downloadFolderPath || "Not set up"}
              </code>
            ),
          }}
        />
        {query.isPending ? <SettingsNote>Loading folders…</SettingsNote> : null}
        {query.isError ? (
          <SettingsNote tone="warning">
            Couldn&apos;t load read-only folders.{" "}
            <button type="button" className="settings-link" onClick={() => query.refetch()}>
              Try again
            </button>
          </SettingsNote>
        ) : null}
        {query.data?.folders.map((folder) => {
          const status = folderStatus(folder, query.data.scanning);
          return (
            <details key={folder.path} className="library-disclosure">
              <summary className="settings-service">
                <span className="settings-service__name">
                  Read-only folder
                  <span
                    aria-live="polite"
                    className={
                      status.warning
                        ? "library-folder__status--warning"
                        : "settings-service__detail"
                    }
                  >
                    {status.text}
                  </span>
                </span>
                <code className="settings-code library-folder__path">{folder.path}</code>
                <ChevronRight aria-hidden="true" className="settings-service__chevron" />
              </summary>
              <SettingsRow
                label={<code className="settings-code">{folder.path}</code>}
                help={
                  folder.insideLibraryFolder
                    ? "Removing read-only access lets Aurral manage these files."
                    : "Removing this folder leaves the files on disk."
                }
              >
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setRemoving(folder)}
                >
                  {folder.insideLibraryFolder ? "Manage folder" : "Remove folder"}
                </button>
              </SettingsRow>
            </details>
          );
        })}
      </SettingsGroup>
      <RemoveReadOnlyFolderModal
        removing={removing?.path ?? null}
        handover={removing?.insideLibraryFolder ?? false}
        busy={removeBusy}
        onCancel={() => setRemoving(null)}
        onConfirm={remove}
      />
    </>
  );
}

function RemoveReadOnlyFolderModal({
  removing,
  handover,
  busy,
  onCancel,
  onConfirm,
}: {
  removing: string | null;
  handover: boolean;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <ConfirmModal
      open={Boolean(removing)}
      title={handover ? "Let Aurral manage this folder?" : "Remove this read-only folder?"}
      body={
        handover
          ? `The music in ${removing} becomes part of the Library folder. Aurral can replace and delete these files like any Library file. Nothing leaves the Library or downloads again.`
          : `The music in ${removing} leaves the Library. The files stay on disk. Playlist and flow tracks that use them download again.`
      }
      confirmLabel={handover ? "Manage folder" : "Remove folder"}
      tone={handover ? "primary" : "danger"}
      busyLabel={handover ? "Saving…" : "Removing…"}
      busy={busy}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}

function AddReadOnlyFolder() {
  const { back } = useSettingsRoute();
  const [draft, setDraft] = useState("");
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState("");

  const add = async () => {
    setAdding(true);
    setAddError("");
    try {
      await parseResponse(
        libraryFilesClient.files["read-only-folders"].$post({ json: { path: draft } }),
      );
      await refreshLibraryFiles();
      back();
    } catch (error) {
      setAddError(errorMessage(error, "Aurral could not add this folder. Nothing was changed."));
    } finally {
      setAdding(false);
    }
  };

  return (
    <SettingsPage title="Add read-only folder" back="Library">
      <SettingsGroup note="Aurral plays these files in place. It never renames, tags, moves or deletes them.">
        <SettingsRow
          label="Path"
          htmlFor="library-read-only-folder"
          help={addError || OUTSIDE_LIBRARY_FOLDER}
          tone={addError ? "warning" : "default"}
          stack
        >
          <DownloadFolderField
            id="library-read-only-folder"
            value={draft}
            suggestFolder={false}
            createOnConfirm={false}
            disabled={adding}
            onChange={(value) => {
              setDraft(value);
              setAddError("");
            }}
          />
        </SettingsRow>
        <SettingsActions>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!draft || adding}
            onClick={add}
          >
            {adding ? <DotLoader size="xs" label={null} /> : null}
            Add folder
          </button>
        </SettingsActions>
      </SettingsGroup>
    </SettingsPage>
  );
}

type IngestCheck = InferResponseType<typeof libraryFilesClient.files.ingest.check.$post, 200>;

function MoveWarning({
  folder,
  mode,
}: {
  folder: string | null | undefined;
  mode: keyof typeof MODE_HELP;
}) {
  return folder && mode === "move" ? (
    <SettingsNote tone="warning">
      Moving files takes them out of the read-only folder{" "}
      <code className="settings-code">{folder}</code>.
    </SettingsNote>
  ) : null;
}

function ImportReview({
  result,
  mode,
  monitor,
  fillTags,
  edit,
  onStarted,
}: {
  result: IngestCheck;
  mode: keyof typeof MODE_HELP;
  monitor: keyof typeof MONITOR_HELP;
  fillTags: boolean;
  edit: () => void;
  onStarted: () => void;
}) {
  const { showError } = useServerSettings();
  const [starting, setStarting] = useState(false);
  const keepMode = result.hardlink.available ? "hardlink" : "copy";
  const ingestMode = mode === "move" ? "move" : keepMode;
  const start = async () => {
    if (starting) return;
    setStarting(true);
    try {
      await parseResponse(
        libraryFilesClient.files.ingest.$post({
          json: {
            sourcePath: result.sourcePath,
            mode: ingestMode,
            monitor,
            fillTags,
          },
        }),
      );
      onStarted();
      await refreshLibraryFiles();
    } catch (error) {
      showError(errorMessage(error, "The import could not start. Nothing was changed."));
    } finally {
      setStarting(false);
    }
  };

  return (
    <SettingsGroup
      title="Review import"
      note={countLabel(result.audioFiles, "music file") + " found. Aurral skips duplicates."}
    >
      <SettingsRow label="From" help={<code className="settings-code">{result.sourcePath}</code>} />
      <SettingsRow label="To" help={<code className="settings-code">{result.downloadRoot}</code>} />
      <SettingsRow
        label={mode === "move" ? "Move into Library" : "Keep originals"}
        help={ingestMode === "copy" ? "Aurral will copy the files." : MODE_HELP[mode]}
      />
      <MoveWarning folder={result.readOnlyFolder} mode={mode} />
      <SettingsRow label={fillTags ? "Fill in missing tags" : "Keep tags as they are"} />
      <SettingsRow
        label={monitor === "none" ? "No monitoring" : "Monitor " + monitor}
        help={MONITOR_HELP[monitor]}
      />
      <SettingsActions>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={starting}
          onClick={edit}
        >
          Edit choices
        </button>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={starting}
          onClick={start}
        >
          {starting ? <DotLoader size="xs" label={null} /> : null}
          {mode === "move" ? "Move and import" : "Start import"}
        </button>
      </SettingsActions>
    </SettingsGroup>
  );
}

function ImportGroup({ busy, operation }: { busy: boolean; operation: FileOperation | null }) {
  const { showError } = useServerSettings();
  const [sourcePath, setSourcePath] = useState("");
  const [mode, setMode] = useState<keyof typeof MODE_HELP>("keep");
  const [monitor, setMonitor] = useState<keyof typeof MONITOR_HELP>("tracks");
  const [fillTags, setFillTags] = useState(true);
  const [reviewing, setReviewing] = useState(false);
  const check = useQuery({
    queryKey: ["library-ingest-check", sourcePath],
    queryFn: ({ signal }) =>
      parseResponse(
        libraryFilesClient.files.ingest.check.$post({ json: { sourcePath } }, { init: { signal } }),
      ),
    enabled: Boolean(sourcePath),
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
  });
  const result = check.data;
  let folderHelp = OUTSIDE_LIBRARY_FOLDER;
  if (check.isLoading) folderHelp = "Checking the folder…";
  if (check.error) folderHelp = errorMessage(check.error, "Aurral could not check this folder.");

  if (reviewing && result && !busy) {
    return (
      <ImportReview
        result={result}
        mode={mode}
        monitor={monitor}
        fillTags={fillTags}
        edit={() => setReviewing(false)}
        onStarted={() => {
          setReviewing(false);
          setSourcePath("");
          setMode("keep");
        }}
      />
    );
  }

  return (
    <>
      <SettingsGroup
        title="Import from"
        actions={
          check.isError ? (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => check.refetch()}>
              Try again
            </button>
          ) : null
        }
      >
        <SettingsRow
          stack
          label={<span className="sr-only">Folder</span>}
          htmlFor="library-ingest-source"
          help={
            result ? (
              <>
                {countLabel(result.audioFiles, "music file")} found. Destination{" "}
                <code className="settings-code">{result.downloadRoot}</code>
              </>
            ) : (
              folderHelp
            )
          }
          tone={check.error ? "warning" : "default"}
        >
          <DownloadFolderField
            id="library-ingest-source"
            value={sourcePath}
            suggestFolder={false}
            createOnConfirm={false}
            onChange={setSourcePath}
          />
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup title="What happens to the files?">
        <LibraryChoice
          name="import-mode"
          label="Keep originals"
          detail={MODE_HELP.keep}
          checked={mode === "keep"}
          onSelect={() => setMode("keep")}
        />
        <LibraryChoice
          name="import-mode"
          label="Move into Library"
          detail={MODE_HELP.move}
          checked={mode === "move"}
          onSelect={() => setMode("move")}
        />
        <MoveWarning folder={result?.readOnlyFolder} mode={mode} />
      </SettingsGroup>
      <SettingsGroup title="After import">
        <SettingsRow
          label="Fill in missing tags"
          htmlFor="library-ingest-fill-tags"
          help="Existing tags stay as they are."
        >
          <PillToggle
            id="library-ingest-fill-tags"
            checked={fillTags}
            aria-label="Fill in missing tags"
            onChange={(event) => setFillTags(event.target.checked)}
          />
        </SettingsRow>
        <SettingsRow label="Monitor" htmlFor="library-ingest-monitor" help={MONITOR_HELP[monitor]}>
          <Select
            id="library-ingest-monitor"
            value={monitor}
            onChange={setMonitor}
            options={[
              { value: "none", label: "None" },
              { value: "tracks", label: "Tracks" },
              { value: "albums", label: "Albums" },
            ]}
          />
        </SettingsRow>
        <SettingsNote>Importing never monitors artists.</SettingsNote>
        <LibraryFileOperation
          operation={operation}
          onChanged={refreshLibraryFiles}
          showError={showError}
          action={
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!result?.audioFiles || busy}
              onClick={() => setReviewing(true)}
            >
              Review import
            </button>
          }
        />
      </SettingsGroup>
    </>
  );
}

function CleanUpGroup({ busy, operation }: { busy: boolean; operation: FileOperation | null }) {
  const { showError } = useServerSettings();
  const [starting, setStarting] = useState(false);

  const cleanUp = async () => {
    setStarting(true);
    try {
      await parseResponse(libraryFilesClient.files.cleanup.$post());
      await refreshLibraryFiles();
    } catch (error) {
      showError(errorMessage(error, "Clean up could not start. Nothing was changed."));
    } finally {
      setStarting(false);
    }
  };

  return (
    <SettingsGroup note="Renames Library files to Aurral's naming and fills missing tags. Read-only folders stay untouched. Duplicates are removed only when you ask.">
      <LibraryFileOperation
        operation={operation}
        onChanged={refreshLibraryFiles}
        showError={showError}
        action={
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy || starting}
            onClick={cleanUp}
          >
            {starting ? <DotLoader size="xs" label={null} /> : null}
            Clean up Library
          </button>
        }
      />
    </SettingsGroup>
  );
}

function operationRowStatus(operation: FileOperation | null) {
  if (!operation) return null;
  if (ACTIVE_LIBRARY_FILE_STATUSES.has(operation.status)) return { label: "Running" } as const;
  if (operation.status === "failed") return { label: "Failed", tone: "error" } as const;
  return null;
}

function operationForKind(
  operation: FileOperation | null,
  kind: NonNullable<FileOperation>["kind"],
) {
  return operation?.kind === kind ? operation : null;
}

export function LibrarySection() {
  const item = useSettingsItem();
  const { hasFeature } = useAuth();
  if (item === "monitoring") return <DefaultRulesPage />;
  if (item === "excluded") return <RemovedMonitoringPage />;
  if (item === "folder")
    return (
      <SettingsPage title="Library folder" back="Library">
        <LibraryFolderGroup />
      </SettingsPage>
    );
  if (item === "add-folder") return <AddReadOnlyFolder />;
  if (item === "playlist-files")
    return (
      <SettingsPage title="Playlist files" back="Library">
        <PlaylistFilesGroup />
      </SettingsPage>
    );
  if (item === "friends" && hasFeature("friendLibraries"))
    return (
      <SettingsPage title="Friend libraries" back="Library">
        <FriendLibrariesGroup />
      </SettingsPage>
    );
  return <LibraryFileSettings item={item} />;
}

function LibraryFileSettings({ item }: { item: string | null }) {
  const files = useLibraryFiles();
  const operationQuery = useLibraryFileOperation(files.data?.operation?.id ?? null);
  const operation = operationQuery.data || files.data?.operation || null;
  const busy = Boolean(operation && ACTIVE_LIBRARY_FILE_STATUSES.has(operation.status));

  if (item === "import") {
    return (
      <SettingsPage title="Import a folder" back="Library">
        <ImportGroup busy={busy} operation={operationForKind(operation, "ingest")} />
      </SettingsPage>
    );
  }
  if (item === "cleanup") {
    return (
      <SettingsPage title="Clean up Library" back="Library">
        <CleanUpGroup busy={busy} operation={operationForKind(operation, "cleanup")} />
      </SettingsPage>
    );
  }

  return (
    <SettingsPage title="Library">
      <FoldersGroup />
      <MonitoringGroup />
      <SettingsGroup title="Tools">
        <SettingsServiceRow
          to="library/import"
          name="Import a folder"
          status={operationRowStatus(operationForKind(operation, "ingest"))}
        />
        <SettingsServiceRow
          to="library/cleanup"
          name="Clean up Library"
          status={operationRowStatus(operationForKind(operation, "cleanup"))}
        />
        <SettingsServiceRow
          to="library/playlist-files"
          name="Playlist files"
          status={{ label: "M3U" }}
        />
        <FriendLibrariesRow />
      </SettingsGroup>
      {files.isError ? (
        <SettingsGroup>
          <SettingsNote tone="warning">
            Couldn&apos;t load Library file operations.{" "}
            <button type="button" className="settings-link" onClick={() => files.refetch()}>
              Try again
            </button>
          </SettingsNote>
        </SettingsGroup>
      ) : null}
    </SettingsPage>
  );
}
