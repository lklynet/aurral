export const NOTIFICATION_EVENTS = [
  "notifyDiscoveryUpdated",
  "notifyFlowDone",
  "notifyRequestMade",
  "notifyRequestAvailable",
  "notifyArtistAdded",
  "notifyAlbumAdded",
  "notifyTrackAdded",
] as const;

export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];
