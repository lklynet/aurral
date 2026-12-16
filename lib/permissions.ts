export const DEFAULT_PERMISSIONS = {
  accessPlaylists: true,
  accessFlows: true,
  addArtist: true,
  addAlbum: true,
  changeMonitoring: false,
  editArtistMetadata: false,
  editAlbumMetadata: false,
  downloadFiles: true,
  shareFiles: false,
  deleteArtist: false,
  deleteAlbum: false,
  deleteTrack: false,
};

export type Permissions = typeof DEFAULT_PERMISSIONS;
export type Permission = keyof Permissions | "accessSettings";

export const ADMIN_PERMISSIONS = {
  ...DEFAULT_PERMISSIONS,
  ...Object.fromEntries(Object.keys(DEFAULT_PERMISSIONS).map((key) => [key, true])),
  accessSettings: true,
};

type Viewer = { role?: string; permissions?: Record<string, unknown> };

export function hasPermission(user: Viewer | null | undefined, key: Permission) {
  if (!user) return false;
  if (user.role === "admin") return true;
  const permissions = user.permissions;
  if (!permissions) return false;
  if (key === "downloadFiles" && permissions.downloadFiles === undefined) return true;
  if (key === "accessFlows" && permissions.accessFlows === undefined) {
    return permissions.accessPlaylists === true;
  }
  return permissions[key] === true;
}

export const canAccessCollections = (user: Viewer | null | undefined) =>
  hasPermission(user, "accessPlaylists") || hasPermission(user, "accessFlows");
