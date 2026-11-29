import { DESKTOP_API_FEATURE } from "../../lib/desktop.ts";

export const API_CONTRACT: { version: number; features: string[] } = {
  version: 2,
  features: [
    "libraryStatusFilter",
    "albumEditions",
    "activityCauses",
    "librarySorts",
    "queueCancelAll",
    "queuePause",
    "streamTranscoding",
    "communityPlaylists",
    "friends",
    "playlistMembers",
    "blends",
    "localPeople",
    "friendProfiles",
    "friendBlends",
    "pairing",
    "oidcAppRedirect",
    "streamFlac",
    "activityActions",
    "friendLibraries",
    DESKTOP_API_FEATURE,
  ],
};
