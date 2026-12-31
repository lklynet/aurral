import { isOwnKey } from "./ownKey.ts";

export const IMPORT_PROVIDER_LABELS = {
  "spotify-playlist": "Spotify",
  "listenbrainz-playlist": "ListenBrainz",
  "listenbrainz-createdfor": "ListenBrainz",
  "lastfm-station": "Last.fm",
  "youtube-music-playlist": "YouTube Music",
  "deezer-playlist": "Deezer",
  "aurral-share": "Aurral share",
  "aurral-community": "aurral.org",
  "aurral-discovery": "Aurral",
  "aurral-mix": "Aurral",
} as const;

export type NativeImportProvider = keyof typeof IMPORT_PROVIDER_LABELS;

const PLUGIN_IMPORT_PREFIX = "plugin:";

export const isNativeImportProvider = (provider: unknown): provider is NativeImportProvider =>
  typeof provider === "string" && isOwnKey(IMPORT_PROVIDER_LABELS, provider);

export const isImportProvider = (provider: string) =>
  isNativeImportProvider(provider) || provider.startsWith(PLUGIN_IMPORT_PREFIX);

export const minSyncIntervalHours = (provider: string | undefined) =>
  provider === "spotify-playlist" ? 12 : 1;

export const isProfileMixId = (id: string) => /^weekly-[a-z]+\.[0-9a-f]{16}$/.test(id);

export function playlistSource(provider: string, externalId: string) {
  if (provider === "plugin:deezer") {
    const url = URL.parse(externalId);
    const id =
      url?.origin === "https://www.deezer.com" &&
      /^\/playlist\/([1-9]\d*)$/.exec(url.pathname)?.[1];
    if (id) return { provider: "deezer-playlist", externalId: id };
  }
  return { provider, externalId };
}

export function playlistSourceKey(provider: string, externalId: string) {
  const source = playlistSource(provider, externalId);
  return `${source.provider}:${source.externalId}`;
}
