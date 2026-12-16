import { DEFAULT_PERMISSIONS, type Permissions } from "../../../../lib/permissions.ts";

type Key = keyof Permissions;
type PermissionRow = { keys: [Key, ...Key[]]; label: string; help?: string };
type Section = { title: string; rows: PermissionRow[] };

const labels: Record<Key, string> = {
  accessPlaylists: "Access playlists",
  accessFlows: "Create and run Flows",
  addArtist: "Add artists",
  addAlbum: "Add albums and tracks",
  changeMonitoring: "Follow artists and watch music",
  editAlbumMetadata: "Edit album and track metadata",
  editArtistMetadata: "Edit artist metadata",
  downloadFiles: "Download files to device",
  shareFiles: "Share files by link",
  deleteArtist: "Delete artists",
  deleteAlbum: "Delete albums",
  deleteTrack: "Delete tracks",
};

const personal: Section = {
  title: "Personal",
  rows: [
    { keys: ["accessPlaylists"], label: "Manage playlists" },
    { keys: ["accessFlows"], label: labels.accessFlows },
  ],
};

const library: Section = {
  title: "Shared Library",
  rows: [
    {
      keys: ["addAlbum", "addArtist"],
      label: "Download music",
      help: "Includes missing tracks from playlists and Flows.",
    },
    {
      keys: ["changeMonitoring", "editArtistMetadata", "editAlbumMetadata"],
      label: "Manage the Library",
      help: "Edit matches, tags, artwork and download rules.",
    },
    {
      keys: ["downloadFiles"],
      label: labels.downloadFiles,
      help: "Save tracks and albums to their own device, including through Subsonic.",
    },
    {
      keys: ["shareFiles"],
      label: labels.shareFiles,
      help: "Let anyone with the link listen or download.",
    },
    {
      keys: ["deleteArtist", "deleteAlbum", "deleteTrack"],
      label: "Delete files",
      help: "Removes music from disk for everyone.",
    },
  ],
};

const individual = (key: Key): PermissionRow => ({ keys: [key], label: labels[key] });
const previous: Key[] = [
  "accessPlaylists",
  "addArtist",
  "addAlbum",
  "changeMonitoring",
  "deleteArtist",
  "deleteAlbum",
  "deleteTrack",
];

export function permissionEditor(current: boolean, downloads = false) {
  return {
    defaults: current ? DEFAULT_PERMISSIONS : { ...DEFAULT_PERMISSIONS, accessPlaylists: false },
    payload: (value: Permissions) => {
      if (!current) return Object.fromEntries(previous.map((key) => [key, value[key]]));
      if (downloads) return value;
      const { downloadFiles: _downloadFiles, ...rest } = value;
      return rest;
    },
  };
}

export function permissionSections(
  permissions: Permissions,
  current: boolean,
  downloads = false,
): Section[] {
  if (!current) return [{ title: "Permissions", rows: previous.map(individual) }];
  const visible = library.rows.filter((row) => downloads || !row.keys.includes("downloadFiles"));
  const rows = visible.flatMap((row) =>
    row.keys.some((key) => permissions[key] !== permissions[row.keys[0]])
      ? row.keys.map(individual)
      : [row],
  );
  return [personal, { ...library, rows }];
}
