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

export function permissionEditor(current: boolean) {
  return {
    defaults: current ? DEFAULT_PERMISSIONS : { ...DEFAULT_PERMISSIONS, accessPlaylists: false },
    payload: (value: Permissions) =>
      current ? value : Object.fromEntries(previous.map((key) => [key, value[key]])),
  };
}

export function permissionSections(permissions: Permissions, current: boolean): Section[] {
  if (!current) return [{ title: "Permissions", rows: previous.map(individual) }];
  const rows = library.rows.flatMap((row) =>
    row.keys.some((key) => permissions[key] !== permissions[row.keys[0]])
      ? row.keys.map(individual)
      : [row],
  );
  return [personal, { ...library, rows }];
}
