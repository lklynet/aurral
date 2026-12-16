import {
  DESKTOP_API_FEATURE,
  DESKTOP_HUB_SIGN_IN_FEATURE,
  DESKTOP_OIDC_SIGN_IN_FEATURE,
} from "./desktop.ts";

export const API_VERSION = 2;

export const API_FEATURES = [
  "libraryStatusFilter",
  "trackUsage",
  "albumEditions",
  "artistReleaseArchive",
  "artistArchivePageSize",
  "activityCauses",
  "activityPanel",
  "librarySorts",
  "queueCancelAll",
  "queuePause",
  "streamTranscoding",
  "communityPlaylists",
  "nativePlaylists",
  "friends",
  "playlistMembers",
  "playlistDetails",
  "smartOrganize",
  "blends",
  "localPeople",
  "friendProfiles",
  "profileListening",
  "friendBlends",
  "pairing",
  "oidcAppRedirect",
  "streamFlac",
  "smartRepeat",
  "activityActions",
  "trackRetries",
  "friendLibraries",
  "streamMp4",
  "historyRetryAll",
  "pluginActionLinks",
  "showLocation",
  "activityProgress",
  "discoveryPosition",
  "discoverSongRadio",
  "managedSlskdApiKey",
  "queueResolution",
  "userPermissions",
  "fileDownloads",
  "smartPlaylists",
  "smartPlaylistValues",
  "smartPlaylistFacets",
  "trackDownloadPrepare",
  DESKTOP_API_FEATURE,
  DESKTOP_HUB_SIGN_IN_FEATURE,
  DESKTOP_OIDC_SIGN_IN_FEATURE,
] as const;

export type ApiFeature = (typeof API_FEATURES)[number];

export const API_CONTRACT: { version: number; features: string[] } = {
  version: API_VERSION,
  features: [...API_FEATURES],
};
