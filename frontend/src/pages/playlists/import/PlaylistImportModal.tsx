import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ChevronRight } from "../../../components/icons";
import { SettingsLink } from "../../../navigation/settingsRoute";
import {
  SettingsGroup,
  SettingsNote,
  SettingsPane,
  SettingsRow,
  SettingsShell,
} from "../../Settings/SettingsLayout.tsx";
import { DotLoader } from "../../../components/DotLoader";
import PillToggle from "../../../components/PillToggle";
import { Select } from "../../../components/Select";
import { parseResponse, type InferRequestType, type InferResponseType } from "hono/client";
import { playlistImportsClient } from "../../../utils/api/clients/playlistImports.ts";
import { shareLinksClient } from "../../../utils/api/clients/shareLinks.ts";
import { staticPlaylistsClient } from "../../../utils/api/clients/staticPlaylists.ts";
import { parseM3u, type M3uTrack } from "../../../../../lib/m3u.ts";
import { scrobblingClient } from "../../../utils/api/clients/scrobbling.ts";
import { formatTrackTotal } from "../playlistPageUtils.ts";
import { getAppBasePath, normalizeBasePathWithTrailingSlash } from "../../../utils/basePath";
import { useAuth } from "../../../contexts/AuthContext";
import { queryClient, queryKeys } from "../../../queryClient.ts";
import { pluginImportListsQueryOptions } from "../../../queryOptions.ts";
import { apiFetchWithin, type ApiError } from "../../../utils/api/core.ts";
import { getApiErrorBody, getApiErrorMessage } from "../../../utils/api/errors.ts";
import { minSyncIntervalHours } from "../../../../../lib/importProviders.ts";
import { isRecord } from "../../../../../lib/isRecord.ts";
import { reserveUniqueName, normalizeNameKey } from "../../../utils/staticPlaylists.ts";
import { continueOnServer, HOSTED } from "../../../utils/server.ts";

declare global {
  interface Window {
    onCompleteOauth?: (query: string, onComplete?: () => void) => void;
  }
}

const IMPORT_SOURCES = [
  { id: "spotify", label: "Spotify" },
  { id: "lastfm", label: "Last.fm" },
  { id: "listenbrainz", label: "ListenBrainz" },
  { id: "youtube", label: "YouTube Music" },
  { id: "aurral", label: "Aurral share" },
  { id: "file", label: "M3U file" },
] as const;
type ImportSource = (typeof IMPORT_SOURCES)[number]["id"] | `plugin:${string}`;
const PLUGIN_SOURCE = "plugin:";
type ImportTrack = { artistName: string; title: string };
type FilePlaylist = { name: string; tracks: M3uTrack[]; skipped: number };
type ImportPlaylist = {
  id: string;
  name: string;
  trackCount?: number | null;
  sourceType?: string | null;
};
const importApi = playlistImportsClient.import;
const externalImportFetch = apiFetchWithin(5 * 60 * 1000);

type ImportPreview = InferResponseType<(typeof importApi)["preview"]["$post"], 200>;
type ImportReference = InferRequestType<(typeof importApi)["preview"]["$post"]>["json"];
export function previewSelectedPlaylist(reference: ImportReference) {
  return parseResponse(
    importApi.preview.$post(
      { json: reference },
      reference.provider === "spotify-playlist" ? { fetch: externalImportFetch } : undefined,
    ),
  );
}

type SpotifyTokens =
  | { code: string }
  | {
      accessToken: string;
      refreshToken: string;
      expiresIn: string | number | null | undefined;
    };

const SYNC_INTERVAL_OPTIONS = [
  { value: 0, label: "None" },
  { value: 6, label: "Every 6 hours" },
  { value: 12, label: "Every 12 hours" },
  { value: 24, label: "Every 24 hours" },
  { value: 72, label: "Every 3 days" },
];

const SPOTIFY_OAUTH_BROADCAST_CHANNEL = "aurral-spotify-oauth";
const SPOTIFY_AUTH_REQUIRED_CODE = "SPOTIFY_AUTH_REQUIRED";

function getPlaylistMeta(playlist: ImportPlaylist) {
  const parts = [playlist.trackCount != null ? `${playlist.trackCount} tracks` : "Playlist"];
  if (playlist.sourceType === "lastfm-station") parts.push("Updates from Last.fm");
  else if (playlist.sourceType) parts.push("Updates weekly");
  return parts.join(" · ");
}

const SKIPPED_REASONS: Partial<Record<ImportSource, string>> = {
  spotify: "Skipped unavailable tracks, podcasts, and duplicates.",
  youtube: "Skipped unavailable entries, podcasts, incomplete videos, and duplicates.",
};

function ImportTracksBody({
  loading,
  total,
  shown,
  skipped,
  skippedReason,
}: {
  loading: boolean;
  total: number;
  shown: ImportTrack[];
  skipped: number;
  skippedReason?: string;
}) {
  if (loading) {
    return (
      <p className="settings-loading">
        <DotLoader size="sm" label={null} />
        Counting importable tracks…
      </p>
    );
  }
  if (total === 0) {
    return (
      <SettingsNote tone="warning">No downloadable tracks. Check the source playlist.</SettingsNote>
    );
  }
  return (
    <>
      {shown.map((track, index) => (
        <div key={index} className="playlist-import__track">
          <span className="playlist-import__track-title">{track.title}</span>
          <span className="playlist-import__track-artist">{track.artistName}</span>
        </div>
      ))}
      {total > shown.length ? (
        <p className="playlist-import__track-more">{formatTrackTotal(total - shown.length)} more</p>
      ) : null}
      {skipped > 0 && skippedReason ? <SettingsNote>{skippedReason}</SettingsNote> : null}
    </>
  );
}

function ImportTracks({
  tracks,
  total,
  skipped = 0,
  skippedReason,
  loading = false,
  meta,
}: {
  tracks: ImportTrack[];
  total: number;
  skipped?: number;
  skippedReason?: string;
  loading?: boolean;
  meta?: string;
}) {
  const shown = tracks.slice(0, 5);
  return (
    <SettingsGroup
      title="Tracks"
      actions={
        loading ? null : (
          <span className="settings-group__meta" aria-live="polite">
            {meta ??
              [`${total} importable`, skipped > 0 ? `${skipped} skipped` : null]
                .filter(Boolean)
                .join(" · ")}
          </span>
        )
      }
    >
      <ImportTracksBody
        loading={loading}
        total={total}
        shown={shown}
        skipped={skipped}
        skippedReason={skippedReason}
      />
    </SettingsGroup>
  );
}

function tokensFromHandoffPayload(payload: unknown): SpotifyTokens | null {
  const fields = isRecord(payload) ? payload : {};
  const code = String(fields.code || "").trim();
  if (code) return { code };
  const accessToken = String(fields.access_token || "").trim();
  const refreshToken = String(fields.refresh_token || "").trim();
  if (!accessToken || !refreshToken) return null;
  const expiresIn = fields.expires_in;
  return {
    accessToken,
    refreshToken,
    expiresIn: typeof expiresIn === "string" || typeof expiresIn === "number" ? expiresIn : null,
  };
}

function getOAuthCallbackUrl() {
  const base = normalizeBasePathWithTrailingSlash(getAppBasePath());
  return `${window.location.origin}${base}callback/spotify`;
}

function openSpotifyOAuthPopup(oauthUrl: string) {
  return new Promise<SpotifyTokens>((resolve, reject) => {
    const popup = window.open(oauthUrl, "spotify-oauth", "width=480,height=720");
    if (!popup || popup.closed || typeof popup.closed === "undefined") {
      reject(new Error("Allow popups to connect Spotify."));
      return;
    }

    let settled = false;
    let channel: BroadcastChannel | null | undefined;
    const cleanup = () => {
      delete window.onCompleteOauth;
      if (channel) {
        channel.close();
        channel = null;
      }
      clearTimeout(timeout);
    };
    const finish = (tokens: SpotifyTokens) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(tokens);
    };
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(message));
    };

    try {
      channel = new BroadcastChannel(SPOTIFY_OAUTH_BROADCAST_CHANNEL);
      channel.onmessage = (event: MessageEvent<unknown>) => {
        if (!isRecord(event.data) || event.data.type !== "ready") return;
        const tokens = tokensFromHandoffPayload(event.data.payload);
        if (tokens) finish(tokens);
      };
    } catch (_) {
      channel = null;
    }

    window.onCompleteOauth = (query, onComplete) => {
      delete window.onCompleteOauth;
      onComplete?.();
      const params = new URLSearchParams(query.startsWith("?") ? query.slice(1) : query);
      const tokens = tokensFromHandoffPayload({
        code: params.get("code"),
        access_token: params.get("access_token"),
        refresh_token: params.get("refresh_token"),
        expires_in: params.get("expires_in"),
      });
      if (!tokens) {
        fail("Spotify sign-in was not completed");
        return;
      }
      finish(tokens);
    };

    const timeout = setTimeout(
      () => {
        fail("Spotify sign-in timed out");
      },
      5 * 60 * 1000,
    );
  });
}

const EMPTY_PLAYLISTS: ImportPlaylist[] = [];

function isSpotifyAuthRequired(error: ApiError | null | undefined) {
  return getApiErrorBody(error)?.code === SPOTIFY_AUTH_REQUIRED_CODE;
}

function validLinkPreview(payload: ImportPreview) {
  const { id, name } = payload.playlist;
  if (!id || !name) throw new Error("The link returned an invalid playlist");
  return { ...payload, playlist: { id, name } };
}

function importReference(
  source: ImportSource,
  playlist: ImportPlaylist,
  lastfmUsername: string,
): ImportReference {
  if (source.startsWith(PLUGIN_SOURCE)) return { provider: source, externalId: playlist.id };
  if (source === "listenbrainz")
    return playlist.sourceType
      ? { provider: "listenbrainz-createdfor", externalId: playlist.sourceType }
      : { provider: "listenbrainz-playlist", externalId: playlist.id };
  if (source === "lastfm")
    return {
      provider: "lastfm-station",
      externalId: playlist.id,
      externalUsername: lastfmUsername,
    };
  if (source === "youtube") return { provider: "youtube-music-playlist", externalId: playlist.id };
  return { provider: "spotify-playlist", externalId: playlist.id };
}

function useErrorToast(
  error: ApiError | null | undefined,
  fallback: string,
  showError: ((message: string) => void) | undefined,
  onError?: (error: ApiError) => void,
) {
  const handledRef = useRef<ApiError | null | undefined>(null);
  useEffect(() => {
    if (!error || handledRef.current === error) return;
    handledRef.current = error;
    onError?.(error);
    showError?.(getApiErrorMessage(error, fallback));
  }, [error, fallback, onError, showError]);
}

interface PlaylistImportModalProps {
  onClose: () => void;
  onImported?: () => void;
  showError?: (message: string) => void;
  showSuccess?: (message: string) => void;
  existingPlaylistNames?: string[];
  initialShareUrl?: string;
}

type SharePreviewData = InferResponseType<(typeof shareLinksClient.import.preview)["$post"], 200>;
type PluginImportListEntry = NonNullable<
  Awaited<ReturnType<NonNullable<ReturnType<typeof pluginImportListsQueryOptions>["queryFn"]>>>
>["importLists"][number];

function resolveImportProviderLabel(
  source: ImportSource,
  pluginImportList: PluginImportListEntry | undefined,
) {
  if (pluginImportList) return pluginImportList.label;
  if (source === "listenbrainz") return "ListenBrainz";
  if (source === "lastfm") return "Last.fm";
  if (source === "youtube") return "YouTube Music";
  return "Spotify";
}

function resolveSelectedImportPlaylist(params: {
  source: ImportSource;
  pluginId: string | null;
  linkPlaylist: ImportPlaylist | null;
  sharedPlaylist: SharePreviewData | null;
  filePlaylist: FilePlaylist | null;
  pickedPlaylist: ImportPlaylist | null;
}): ImportPlaylist | null {
  if (params.source === "youtube" || params.pluginId) return params.linkPlaylist;
  if (params.source === "aurral") {
    return params.sharedPlaylist
      ? {
          id: params.sharedPlaylist.url,
          name: params.sharedPlaylist.manifest.title,
          trackCount: params.sharedPlaylist.tracks.length,
        }
      : null;
  }
  if (params.source === "file") {
    return params.filePlaylist
      ? { id: params.filePlaylist.name, name: params.filePlaylist.name }
      : null;
  }
  return params.pickedPlaylist;
}

function resolveActiveSourcePlaylists(params: {
  source: ImportSource;
  spotifyPlaylists: ImportPlaylist[] | undefined;
  listenBrainzConnected: boolean;
  listenBrainzPlaylists: ImportPlaylist[] | undefined;
  lastfmPlaylists: ImportPlaylist[] | undefined;
}) {
  if (params.source === "spotify") return params.spotifyPlaylists ?? EMPTY_PLAYLISTS;
  if (params.source === "listenbrainz") {
    return params.listenBrainzConnected
      ? (params.listenBrainzPlaylists ?? EMPTY_PLAYLISTS)
      : EMPTY_PLAYLISTS;
  }
  if (params.source === "lastfm") return params.lastfmPlaylists ?? EMPTY_PLAYLISTS;
  return EMPTY_PLAYLISTS;
}

function resolveSharePreviewError(error: ApiError | null, hasData: boolean, hasPlaylist: boolean) {
  if (error) return getApiErrorMessage(error, "Could not load this share.");
  if (hasData && !hasPlaylist) return "This link is not a playlist. Open the link to import it.";
  return "";
}

function resolveImportReadyState(params: {
  source: ImportSource;
  sharedPlaylist: SharePreviewData | null;
  filePlaylist: FilePlaylist | null;
  selectedPlaylist: ImportPlaylist | null;
  previewTrackCount: number;
  previewLoading: boolean;
}) {
  if (params.source === "aurral") {
    return {
      canImport: Boolean(params.sharedPlaylist),
      importCount: params.sharedPlaylist?.tracks.length ?? 0,
    };
  }
  if (params.source === "file") {
    return {
      canImport: Boolean(params.filePlaylist),
      importCount: params.filePlaylist?.tracks.length ?? 0,
    };
  }
  return {
    canImport: Boolean(
      params.selectedPlaylist?.id && params.previewTrackCount > 0 && !params.previewLoading,
    ),
    importCount: params.previewTrackCount,
  };
}

function ImportNameRow({
  value,
  disabled,
  onChange,
}: {
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <SettingsRow label="Name" htmlFor="playlist-import-name">
      <input
        id="playlist-import-name"
        type="text"
        className="input"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
      />
    </SettingsRow>
  );
}

function ImportLoadUrlRow({
  id,
  label,
  help,
  error,
  value,
  placeholder,
  loading,
  importing,
  onChange,
  onLoad,
}: {
  id: string;
  label: string;
  help: string;
  error: string;
  value: string;
  placeholder: string;
  loading: boolean;
  importing: boolean;
  onChange: (value: string) => void;
  onLoad: () => void;
}) {
  return (
    <SettingsGroup>
      <SettingsRow
        label={label}
        htmlFor={id}
        help={error || help}
        tone={error ? "error" : "default"}
        stack
      >
        <div className="playlist-import__load">
          <input
            id={id}
            type="text"
            className="input"
            placeholder={placeholder}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                onLoad();
              }
            }}
            autoComplete="off"
            disabled={loading || importing}
          />
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onLoad}
            disabled={loading || importing || !value.trim()}
          >
            {loading ? <DotLoader size="sm" label={null} /> : null}
            Load
          </button>
        </div>
      </SettingsRow>
    </SettingsGroup>
  );
}

function SelectedShareImportView({
  playlistName,
  importing,
  sharedPlaylist,
  shareSync,
  shareFiles,
  onChangeName,
  onChangeShareSync,
  onChangeShareFiles,
}: {
  playlistName: string;
  importing: boolean;
  sharedPlaylist: SharePreviewData;
  shareSync: boolean;
  shareFiles: boolean;
  onChangeName: (value: string) => void;
  onChangeShareSync: (value: boolean) => void;
  onChangeShareFiles: (value: boolean) => void;
}) {
  const showSenderFiles = !shareSync && sharedPlaylist.canDownload && sharedPlaylist.downloads > 0;
  const downloadSizeMb = sharedPlaylist.downloadBytes
    ? `${Math.max(1, Math.round(sharedPlaylist.downloadBytes / 1024 / 1024)).toLocaleString()} MB`
    : null;
  return (
    <>
      <SettingsGroup>
        <ImportNameRow value={playlistName} disabled={importing} onChange={onChangeName} />
        <SettingsRow
          label="Keep synced"
          htmlFor="playlist-import-share-sync"
          help="Checks daily. New tracks download with your sources."
        >
          <input
            id="playlist-import-share-sync"
            type="radio"
            name="playlist-import-share-mode"
            className="artist-checkbox"
            checked={shareSync}
            onChange={() => onChangeShareSync(true)}
            disabled={importing}
          />
        </SettingsRow>
        <SettingsRow
          label="Import once"
          htmlFor="playlist-import-share-once"
          help={
            shareFiles && sharedPlaylist.canDownload
              ? "Saves today's tracklist with the sender's files."
              : "Saves today's tracklist without downloading."
          }
        >
          <input
            id="playlist-import-share-once"
            type="radio"
            name="playlist-import-share-mode"
            className="artist-checkbox"
            checked={!shareSync}
            onChange={() => onChangeShareSync(false)}
            disabled={importing}
          />
        </SettingsRow>
        {showSenderFiles ? (
          <SettingsRow
            label="Use the sender's files"
            help={[formatTrackTotal(sharedPlaylist.downloads), downloadSizeMb]
              .filter(Boolean)
              .join(", ")}
          >
            <PillToggle
              checked={shareFiles}
              aria-label="Use the sender's files"
              onChange={(event) => onChangeShareFiles(event.target.checked)}
              disabled={importing}
            />
          </SettingsRow>
        ) : null}
      </SettingsGroup>
      <ImportTracks
        tracks={sharedPlaylist.tracks}
        total={sharedPlaylist.tracks.length}
        meta={[
          formatTrackTotal(sharedPlaylist.tracks.length),
          sharedPlaylist.ready ? `${sharedPlaylist.ready} in your Library` : null,
        ]
          .filter(Boolean)
          .join(" · ")}
      />
    </>
  );
}

function SelectedFileImportView({
  playlistName,
  importing,
  filePlaylist,
  fileDownloadMissing,
  onChangeName,
  onChangeDownloadMissing,
}: {
  playlistName: string;
  importing: boolean;
  filePlaylist: FilePlaylist;
  fileDownloadMissing: boolean;
  onChangeName: (value: string) => void;
  onChangeDownloadMissing: (value: boolean) => void;
}) {
  return (
    <>
      <SettingsGroup>
        <ImportNameRow value={playlistName} disabled={importing} onChange={onChangeName} />
        <SettingsRow
          label="Download missing tracks"
          help={
            fileDownloadMissing
              ? "Tracks not in your Library download with your sources."
              : "Tracks not in your Library are saved without downloading."
          }
        >
          <PillToggle
            checked={fileDownloadMissing}
            aria-label="Download missing tracks"
            onChange={(event) => onChangeDownloadMissing(event.target.checked)}
            disabled={importing}
          />
        </SettingsRow>
      </SettingsGroup>
      <ImportTracks
        tracks={filePlaylist.tracks.map((track) => ({
          artistName: track.artistName,
          title: track.trackName,
        }))}
        total={filePlaylist.tracks.length}
        skipped={filePlaylist.skipped}
        skippedReason="Skipped entries with missing artist or track details."
      />
    </>
  );
}

function SelectedExternalImportView({
  source,
  playlistName,
  importing,
  allowSync,
  syncIntervalHours,
  keepRemovedTracks,
  previewTracks,
  previewTrackCount,
  previewSkipped,
  previewLoading,
  onChangeName,
  onChangeSyncInterval,
  onChangeKeepRemoved,
}: {
  source: ImportSource;
  playlistName: string;
  importing: boolean;
  allowSync: boolean;
  syncIntervalHours: number;
  keepRemovedTracks: boolean;
  previewTracks: { artistName: string; trackName: string }[];
  previewTrackCount: number;
  previewSkipped: number;
  previewLoading: boolean;
  onChangeName: (value: string) => void;
  onChangeSyncInterval: (hours: number) => void;
  onChangeKeepRemoved: (keep: boolean) => void;
}) {
  const minSyncInterval = minSyncIntervalHours(source === "spotify" ? "spotify-playlist" : source);
  return (
    <>
      <SettingsGroup>
        <ImportNameRow value={playlistName} disabled={importing} onChange={onChangeName} />
        {allowSync ? (
          <>
            <SettingsRow label="Sync" htmlFor="playlist-import-interval">
              <Select
                id="playlist-import-interval"
                value={syncIntervalHours && Math.max(syncIntervalHours, minSyncInterval)}
                onChange={onChangeSyncInterval}
                disabled={importing}
                options={SYNC_INTERVAL_OPTIONS.filter(
                  ({ value }) => !value || value >= minSyncInterval,
                )}
              />
            </SettingsRow>
            {syncIntervalHours > 0 ? (
              <SettingsRow label="Keep tracks removed on sync">
                <PillToggle
                  checked={keepRemovedTracks}
                  aria-label="Keep tracks removed on sync"
                  onChange={(event) => onChangeKeepRemoved(event.target.checked)}
                  disabled={importing}
                />
              </SettingsRow>
            ) : null}
          </>
        ) : null}
      </SettingsGroup>
      <ImportTracks
        tracks={previewTracks.map((track) => ({
          artistName: track.artistName,
          title: track.trackName,
        }))}
        total={previewTrackCount}
        skipped={previewSkipped}
        skippedReason={
          SKIPPED_REASONS[source] ?? "Skipped entries with missing artist or track details."
        }
        loading={previewLoading}
      />
    </>
  );
}

function SourceAccountActionButton({
  source,
  spotifyLoading,
  lastfmLoading,
  importing,
  onDisconnectSpotify,
  onChangeLastfm,
}: {
  source: ImportSource;
  spotifyLoading: boolean;
  lastfmLoading: boolean;
  importing: boolean;
  onDisconnectSpotify: () => void;
  onChangeLastfm: () => void;
}) {
  if (source === "spotify") {
    return (
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        onClick={onDisconnectSpotify}
        disabled={spotifyLoading || importing}
      >
        Disconnect
      </button>
    );
  }
  if (source === "lastfm") {
    return (
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        onClick={onChangeLastfm}
        disabled={lastfmLoading || importing}
      >
        Change
      </button>
    );
  }
  return null;
}

function ConnectedPlaylistsBody({
  listLoading,
  playlistsCount,
  filteredPlaylists,
  importing,
  onSelectPlaylist,
}: {
  listLoading: boolean;
  playlistsCount: number;
  filteredPlaylists: ImportPlaylist[];
  importing: boolean;
  onSelectPlaylist: (playlist: ImportPlaylist) => void;
}) {
  if (listLoading && playlistsCount === 0) {
    return (
      <p className="settings-loading">
        <DotLoader size="sm" label={null} />
        Loading playlists…
      </p>
    );
  }
  if (filteredPlaylists.length === 0) {
    return <SettingsNote>No playlists found</SettingsNote>;
  }
  return (
    <>
      {filteredPlaylists.map((playlist) => (
        <button
          key={playlist.id}
          type="button"
          className="settings-service"
          onClick={() => onSelectPlaylist(playlist)}
          disabled={importing}
        >
          <span className="settings-service__name">{playlist.name}</span>
          <span className="settings-service__status settings-service__status--muted">
            {getPlaylistMeta(playlist)}
          </span>
          <ChevronRight className="settings-service__chevron" aria-hidden="true" />
        </button>
      ))}
    </>
  );
}

function resolveConnectedAccountMeta(params: {
  source: ImportSource;
  sourceLabel: string;
  spotifyLoading: boolean;
  listenBrainzLoading: boolean;
  lastfmLoading: boolean;
  spotifyDisplayName: string | null;
  listenBrainzDisplayName: string | null;
  lastfmUsername: string;
}) {
  if (params.source === "spotify") {
    return {
      listLoading: params.spotifyLoading,
      displayName: params.spotifyDisplayName || params.sourceLabel,
    };
  }
  if (params.source === "listenbrainz") {
    return {
      listLoading: params.listenBrainzLoading,
      displayName: params.listenBrainzDisplayName || params.sourceLabel,
    };
  }
  return {
    listLoading: params.lastfmLoading,
    displayName: params.lastfmUsername || params.sourceLabel,
  };
}

function renderDirectInputSourcePane(params: {
  source: ImportSource;
  pluginId: string | null;
  pluginImportList: PluginImportListEntry | undefined;
  fileError: string;
  shareError: string;
  shareUrl: string;
  shareFetching: boolean;
  linkError: string;
  youtubeUrl: string;
  previewLoading: boolean;
  importing: boolean;
  onChooseFile: (file: File | undefined) => void;
  onChangeShareUrl: (value: string) => void;
  onLoadShare: () => void;
  onChangeYoutubeUrl: (value: string) => void;
  onPreviewYoutube: () => void;
}) {
  if (params.source === "file") {
    return (
      <SettingsGroup>
        <SettingsRow
          label="Playlist file"
          htmlFor="playlist-import-file"
          help={params.fileError || "Choose an M3U playlist exported from any player."}
          tone={params.fileError ? "error" : "default"}
          stack
        >
          <input
            id="playlist-import-file"
            type="file"
            className="input"
            accept=".m3u,.m3u8,audio/x-mpegurl,audio/mpegurl"
            onChange={(event) => params.onChooseFile(event.target.files?.[0])}
            disabled={params.importing}
          />
        </SettingsRow>
      </SettingsGroup>
    );
  }
  if (params.source === "aurral") {
    return (
      <ImportLoadUrlRow
        id="playlist-import-share-url"
        label="Share link or code"
        help="Paste a share link or code from aurral.org."
        error={params.shareError}
        value={params.shareUrl}
        placeholder="https://aurral.org/s/… or code"
        loading={params.shareFetching}
        importing={params.importing}
        onChange={params.onChangeShareUrl}
        onLoad={params.onLoadShare}
      />
    );
  }
  if (params.pluginId) {
    return (
      <ImportLoadUrlRow
        id="playlist-import-plugin-url"
        label="Playlist link"
        help={
          params.pluginImportList
            ? `Use a link from ${params.pluginImportList.hosts.join(", ")}. Plugins can take up to 2 minutes.`
            : ""
        }
        error={params.linkError}
        value={params.youtubeUrl}
        placeholder="https://…"
        loading={params.previewLoading}
        importing={params.importing}
        onChange={params.onChangeYoutubeUrl}
        onLoad={params.onPreviewYoutube}
      />
    );
  }
  if (params.source === "youtube") {
    return (
      <ImportLoadUrlRow
        id="playlist-import-youtube-url"
        label="Playlist URL"
        help="Use a public YouTube or YouTube Music playlist."
        error={params.linkError}
        value={params.youtubeUrl}
        placeholder="https://music.youtube.com/playlist?list=…"
        loading={params.previewLoading}
        importing={params.importing}
        onChange={params.onChangeYoutubeUrl}
        onLoad={params.onPreviewYoutube}
      />
    );
  }
  return null;
}

function LastfmConnectGroup({
  lastfmUsernameDraft,
  lastfmLoading,
  importing,
  onChangeLastfmDraft,
  onLoadLastfm,
}: {
  lastfmUsernameDraft: string;
  lastfmLoading: boolean;
  importing: boolean;
  onChangeLastfmDraft: (value: string) => void;
  onLoadLastfm: (username: string) => void;
}) {
  return (
    <SettingsGroup>
      <SettingsRow
        label="Last.fm username"
        htmlFor="playlist-import-lastfm-username"
        help="Loads your Library, Mix, and Recommended stations. Saved for future syncs."
        stack
      >
        <div className="playlist-import__load">
          <input
            id="playlist-import-lastfm-username"
            type="text"
            className="input"
            value={lastfmUsernameDraft}
            onChange={(event) => onChangeLastfmDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") onLoadLastfm(lastfmUsernameDraft);
            }}
            autoComplete="off"
            disabled={lastfmLoading || importing}
          />
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => onLoadLastfm(lastfmUsernameDraft)}
            disabled={lastfmLoading || !lastfmUsernameDraft.trim() || importing}
          >
            {lastfmLoading ? <DotLoader size="sm" label={null} /> : null}
            Load
          </button>
        </div>
      </SettingsRow>
    </SettingsGroup>
  );
}

function renderAccountConnectPane(params: {
  source: ImportSource;
  spotifyConnected: boolean;
  spotifyLoading: boolean;
  listenBrainzConnected: boolean;
  listenBrainzLoading: boolean;
  lastfmUsername: string;
  lastfmUsernameDraft: string;
  lastfmLoading: boolean;
  importing: boolean;
  onConnectSpotify: () => void;
  onClose: () => void;
  onChangeLastfmDraft: (value: string) => void;
  onLoadLastfm: (username: string) => void;
}) {
  if (params.source === "spotify" && !params.spotifyConnected) {
    return (
      <SettingsGroup>
        <SettingsRow label="Spotify account" help="Connect to see your playlists.">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={params.onConnectSpotify}
            disabled={params.spotifyLoading || params.importing}
          >
            {params.spotifyLoading ? <DotLoader size="sm" label={null} /> : null}
            Connect Spotify
          </button>
        </SettingsRow>
      </SettingsGroup>
    );
  }
  if (params.source === "listenbrainz" && !params.listenBrainzConnected) {
    return (
      <SettingsGroup>
        <SettingsRow
          label="ListenBrainz account"
          help={
            params.listenBrainzLoading
              ? "Checking…"
              : "Link your ListenBrainz.org token in Settings first."
          }
        >
          <SettingsLink
            to="listening/listenbrainz"
            className="btn btn-secondary btn-sm"
            onClick={params.onClose}
          >
            Open Settings
          </SettingsLink>
        </SettingsRow>
      </SettingsGroup>
    );
  }
  if (params.source === "lastfm" && !params.lastfmUsername) {
    return (
      <LastfmConnectGroup
        lastfmUsernameDraft={params.lastfmUsernameDraft}
        lastfmLoading={params.lastfmLoading}
        importing={params.importing}
        onChangeLastfmDraft={params.onChangeLastfmDraft}
        onLoadLastfm={params.onLoadLastfm}
      />
    );
  }
  return null;
}

function ImportSourceConnectPane(
  params: Parameters<typeof renderDirectInputSourcePane>[0] &
    Parameters<typeof renderAccountConnectPane>[0],
) {
  return renderDirectInputSourcePane(params) ?? renderAccountConnectPane(params);
}

function useSpotifyImportState(params: {
  source: ImportSource;
  showError?: (message: string) => void;
  handleSpotifyError: (error: ApiError) => void;
  onClearPicked: () => void;
}) {
  const spotifyStatusQuery = useQuery({
    queryKey: queryKeys.spotifyImportStatus,
    queryFn: () => parseResponse(importApi.spotify.status.$get()),
    staleTime: 0,
  });
  const connected = Boolean(spotifyStatusQuery.data?.connected);
  const playlistsQuery = useQuery({
    queryKey: queryKeys.playlistImportList("spotify"),
    queryFn: () => parseResponse(importApi.spotify.playlists.$get()),
    enabled: params.source === "spotify" && connected,
  });
  const connectSpotify = useMutation({
    mutationFn: async () => {
      const { oauthUrl } = await parseResponse(
        importApi.spotify.oauth.start.$post({ json: { callbackUrl: getOAuthCallbackUrl() } }),
      );
      const tokens = await openSpotifyOAuthPopup(oauthUrl);
      return parseResponse(importApi.spotify.oauth.complete.$post({ json: tokens }));
    },
    onSuccess: (status) => {
      queryClient.removeQueries({ queryKey: queryKeys.playlistImportPrefix("spotify") });
      queryClient.setQueryData(queryKeys.spotifyImportStatus, {
        connected: true,
        displayName: status.displayName || null,
        connectedAt: status.connectedAt || null,
      });
    },
    onError: (error) => {
      params.handleSpotifyError(error);
      params.showError?.(getApiErrorMessage(error, "Failed to connect Spotify"));
    },
  });
  const disconnectSpotifyAccount = useMutation({
    mutationFn: () => parseResponse(importApi.spotify.$delete()),
    onSuccess: () => {
      queryClient.removeQueries({ queryKey: queryKeys.playlistImportPrefix("spotify") });
      queryClient.setQueryData(queryKeys.spotifyImportStatus, {
        connected: false,
        displayName: null,
      });
      params.onClearPicked();
    },
    onError: (error) => {
      params.showError?.(error.message || "Failed to disconnect Spotify");
    },
  });

  useErrorToast(
    params.source === "spotify" ? playlistsQuery.error : null,
    "Failed to load Spotify playlists",
    params.showError,
    params.handleSpotifyError,
  );

  return {
    spotifyStatus: {
      connected,
      displayName: playlistsQuery.data?.user || spotifyStatusQuery.data?.displayName || null,
    },
    spotifyPlaylistsQuery: playlistsQuery,
    spotifyLoading: [
      connectSpotify.isPending,
      disconnectSpotifyAccount.isPending,
      playlistsQuery.isLoading,
    ].some(Boolean),
    connectSpotify,
    disconnectSpotifyAccount,
  };
}

function useListenBrainzImportState(source: ImportSource, showError?: (message: string) => void) {
  const isListenBrainz = source === "listenbrainz";
  const scrobbleStatusQuery = useQuery({
    queryKey: queryKeys.scrobbleStatus,
    queryFn: () => parseResponse(scrobblingClient.status.$get()),
    enabled: isListenBrainz,
    staleTime: 0,
  });
  const account = scrobbleStatusQuery.data?.listenbrainz;
  const isAccountConnected = account?.connected === true && !account.baseUrl;
  const playlistsQuery = useQuery({
    queryKey: queryKeys.playlistImportList("listenbrainz"),
    queryFn: () => parseResponse(importApi.listenbrainz.playlists.$get()),
    enabled: isListenBrainz && isAccountConnected,
  });
  useErrorToast(
    isListenBrainz ? scrobbleStatusQuery.error || playlistsQuery.error : null,
    "Failed to load ListenBrainz playlists",
    showError,
  );
  return {
    listenBrainzStatus: {
      connected: isAccountConnected && !playlistsQuery.isError,
      displayName: playlistsQuery.data?.user || account?.displayName || null,
    },
    listenBrainzPlaylistsQuery: playlistsQuery,
    listenBrainzLoading: [scrobbleStatusQuery.isLoading, playlistsQuery.isLoading].some(Boolean),
  };
}

function useImportSourceQueries(params: {
  source: ImportSource;
  lastfmRequestedUsername: string;
  pickedPlaylist: ImportPlaylist | null;
  requestedShareUrl: string;
  showError?: (message: string) => void;
  handleSpotifyError: (error: ApiError) => void;
  onClearPicked: () => void;
}) {
  const { source, lastfmRequestedUsername, pickedPlaylist, requestedShareUrl } = params;
  const spotify = useSpotifyImportState(params);
  const listenBrainz = useListenBrainzImportState(source, params.showError);

  const lastfmPlaylistsQuery = useQuery({
    queryKey: queryKeys.playlistImportList("lastfm", lastfmRequestedUsername),
    queryFn: () =>
      parseResponse(
        importApi.lastfm.playlists.$get({ query: { username: lastfmRequestedUsername } }),
      ),
    enabled: source === "lastfm" && Boolean(lastfmRequestedUsername),
  });
  const lastfmUsername = lastfmPlaylistsQuery.isSuccess ? lastfmRequestedUsername : "";

  const previewQuery = useQuery({
    queryKey: queryKeys.playlistImportPreview(source, pickedPlaylist?.id, {
      sourceType: pickedPlaylist?.sourceType || null,
      username: source === "lastfm" ? lastfmUsername : null,
    }),
    queryFn: () => {
      if (!pickedPlaylist) throw new Error("No playlist selected");
      return previewSelectedPlaylist(importReference(source, pickedPlaylist, lastfmUsername));
    },
    enabled: ["spotify", "listenbrainz", "lastfm"].includes(source) && Boolean(pickedPlaylist?.id),
  });

  const sharePreview = useQuery({
    queryKey: ["share-import", requestedShareUrl],
    queryFn: () =>
      parseResponse(shareLinksClient.import.preview.$post({ json: { url: requestedShareUrl } })),
    enabled: source === "aurral" && Boolean(requestedShareUrl),
    retry: false,
    staleTime: 60_000,
  });

  useErrorToast(
    source === "lastfm" ? lastfmPlaylistsQuery.error : null,
    "Failed to load Last.fm stations",
    params.showError,
  );
  useErrorToast(
    previewQuery.error,
    "Failed to preview playlist",
    params.showError,
    params.handleSpotifyError,
  );

  return {
    ...spotify,
    ...listenBrainz,
    lastfmPlaylistsQuery,
    lastfmUsername,
    lastfmLoading: lastfmPlaylistsQuery.isFetching,
    previewQuery,
    sharePreview,
  };
}

function PlaylistImportNav({
  importSources,
  source,
  importing,
  onSelectSource,
}: {
  importSources: { id: ImportSource; label: string }[];
  source: ImportSource;
  importing: boolean;
  onSelectSource: (source: ImportSource) => void;
}) {
  return (
    <nav className="settings-dialog__group" aria-label="Import from">
      {importSources.map((entry) => {
        const active = entry.id === source;
        return (
          <button
            key={entry.id}
            type="button"
            className={`settings-dialog__link${active ? " is-active" : ""}`}
            aria-current={active ? "page" : undefined}
            onClick={() => onSelectSource(entry.id)}
            disabled={importing}
          >
            {entry.label}
          </button>
        );
      })}
    </nav>
  );
}

const IMPORT_MODAL_DEFAULTS = {
  existingPlaylistNames: [] as string[],
  initialShareUrl: "",
};

type ValidLinkPreview = ReturnType<typeof validLinkPreview>;

function resolveLinkPreviewMeta(
  linkPreview: { data?: ValidLinkPreview; error: ApiError | null },
  pluginId: string | null,
) {
  const linkPlaylist: ImportPlaylist | null = linkPreview.data
    ? { ...linkPreview.data.playlist, trackCount: Number(linkPreview.data.trackCount || 0) }
    : null;
  const linkError = linkPreview.error
    ? getApiErrorMessage(
        linkPreview.error,
        pluginId ? "Couldn't read that link" : "Failed to preview YouTube Music playlist",
      )
    : "";
  return { linkPlaylist, linkError };
}

function resolveImportPreviewData(params: {
  source: ImportSource;
  pluginId: string | null;
  linkPreview: { data?: ValidLinkPreview; error: ApiError | null; isPending: boolean };
  previewQuery: { data?: ImportPreview; isLoading: boolean };
  sharePreview: { data?: SharePreviewData; error: ApiError | null };
  filePlaylist: FilePlaylist | null;
  pickedPlaylist: ImportPlaylist | null;
}) {
  const sharedPlaylist =
    params.sharePreview.data?.manifest.kind === "playlist" ? params.sharePreview.data : null;
  const shareError = resolveSharePreviewError(
    params.sharePreview.error,
    Boolean(params.sharePreview.data),
    Boolean(sharedPlaylist),
  );
  const { linkPlaylist, linkError } = resolveLinkPreviewMeta(params.linkPreview, params.pluginId);
  const selectedPlaylist = resolveSelectedImportPlaylist({
    source: params.source,
    pluginId: params.pluginId,
    linkPlaylist,
    sharedPlaylist,
    filePlaylist: params.filePlaylist,
    pickedPlaylist: params.pickedPlaylist,
  });
  const usesLinkPreview = params.source === "youtube" || Boolean(params.pluginId);
  const previewPayload = usesLinkPreview ? params.linkPreview.data : params.previewQuery.data;
  const previewLoading = usesLinkPreview
    ? params.linkPreview.isPending
    : params.previewQuery.isLoading;

  return {
    sharedPlaylist,
    shareError,
    linkError,
    selectedPlaylist,
    usesLinkPreview,
    previewLoading,
    previewTrackCount: Number(previewPayload?.trackCount || 0),
    previewSkipped: Number(previewPayload?.skipped || 0),
    previewTracks: Array.isArray(previewPayload?.previewTracks) ? previewPayload.previewTracks : [],
  };
}

function useImportSourceCatalog(source: ImportSource, canAccessPlaylists: boolean) {
  const pluginImportLists = useQuery(pluginImportListsQueryOptions(canAccessPlaylists));
  const pluginId = source.startsWith(PLUGIN_SOURCE) ? source.slice(PLUGIN_SOURCE.length) : null;
  const lists = pluginImportLists.data?.importLists ?? [];
  const pluginImportList = pluginId
    ? lists.find((entry) => entry.pluginId === pluginId)
    : undefined;
  const importSources: { id: ImportSource; label: string }[] = [
    ...IMPORT_SOURCES,
    ...lists.map((entry) => ({
      id: `${PLUGIN_SOURCE}${entry.pluginId}` as const,
      label: entry.label,
    })),
  ];
  const sourceLabel = importSources.find((entry) => entry.id === source)?.label ?? "";
  return { pluginId, pluginImportList, importSources, sourceLabel };
}

function ImportPaneActionButton({
  selected,
  importing,
  canImport,
  importCount,
  onClick,
}: {
  selected: boolean;
  importing: boolean;
  canImport: boolean;
  importCount: number;
  onClick: () => void;
}) {
  if (!selected) return null;
  return (
    <button
      type="button"
      className="btn btn-primary btn-sm"
      onClick={onClick}
      disabled={importing || !canImport}
    >
      {importing ? <DotLoader size="sm" label={null} /> : null}
      {importCount > 0 ? `Import ${formatTrackTotal(importCount)}` : "Import"}
    </button>
  );
}

function buildImportPaneHeader(
  selected: ImportPlaylist | null,
  sourceLabel: string,
  clearSelection: () => void,
  onShowNav: () => void,
) {
  if (selected) {
    return {
      crumbs: [{ label: "Import" }, { label: sourceLabel, onClick: clearSelection }],
      title: selected.name,
      backLabel: `Back to ${sourceLabel}`,
      onBack: clearSelection,
    };
  }
  return {
    crumbs: [{ label: "Import" }],
    title: sourceLabel,
    backLabel: "Back to import",
    onBack: onShowNav,
  };
}

export function PlaylistImportModal(rawProps: PlaylistImportModalProps) {
  const { onClose, onImported, showError, showSuccess, existingPlaylistNames, initialShareUrl } = {
    ...IMPORT_MODAL_DEFAULTS,
    ...rawProps,
  };
  const { user } = useAuth();
  const [source, setSource] = useState<ImportSource>(initialShareUrl ? "aurral" : "spotify");
  const [shareUrl, setShareUrl] = useState(initialShareUrl);
  const [requestedShareUrl, setRequestedShareUrl] = useState(initialShareUrl);
  const [view, setView] = useState<"nav" | "pane">(initialShareUrl ? "pane" : "nav");
  const [shareSync, setShareSync] = useState(true);
  const [shareFiles, setShareFiles] = useState(false);
  const [lastfmUsernameDraft, setLastfmUsernameDraft] = useState("");
  const [lastfmRequestedUsername, setLastfmRequestedUsername] = useState("");
  const [youtubeUrl, setYoutubeUrl] = useState("");
  const [filePlaylist, setFilePlaylist] = useState<FilePlaylist | null>(null);
  const [fileError, setFileError] = useState("");
  const [fileDownloadMissing, setFileDownloadMissing] = useState(true);
  const [playlistQuery, setPlaylistQuery] = useState("");
  const [pickedPlaylist, setPickedPlaylist] = useState<ImportPlaylist | null>(null);
  const [playlistNameDraft, setPlaylistNameDraft] = useState<string | null>(null);
  const [syncIntervalHours, setSyncIntervalHours] = useState(24);
  const [keepRemovedTracks, setKeepRemovedTracks] = useState(true);

  const reservedNameKeys = useMemo(
    () => new Set(existingPlaylistNames.map((name) => normalizeNameKey(name)).filter(Boolean)),
    [existingPlaylistNames],
  );
  const linkPreview = useMutation({
    mutationFn: (reference: ImportReference) =>
      parseResponse(
        importApi.preview.$post({ json: reference }, { fetch: externalImportFetch }),
      ).then(validLinkPreview),
  });
  const resetLinkPreview = linkPreview.reset;
  const { pluginId, pluginImportList, importSources, sourceLabel } = useImportSourceCatalog(
    source,
    user?.permissions.accessPlaylists !== false,
  );

  const resetState = useCallback(() => {
    setSource("spotify");
    setLastfmUsernameDraft("");
    setLastfmRequestedUsername("");
    setYoutubeUrl("");
    setFilePlaylist(null);
    setFileError("");
    setPlaylistQuery("");
    setPickedPlaylist(null);
    setPlaylistNameDraft(null);
    setSyncIntervalHours(24);
    setKeepRemovedTracks(true);
    resetLinkPreview();
  }, [resetLinkPreview]);

  const handleSpotifyError = useCallback(
    (error: ApiError) => {
      if (!isSpotifyAuthRequired(error)) return;
      queryClient.removeQueries({ queryKey: queryKeys.playlistImportPrefix("spotify") });
      queryClient.setQueryData(queryKeys.spotifyImportStatus, {
        connected: false,
        displayName: null,
        connectedAt: null,
      });
      resetState();
    },
    [resetState],
  );

  const queries = useImportSourceQueries({
    source,
    lastfmRequestedUsername,
    pickedPlaylist,
    requestedShareUrl,
    showError,
    handleSpotifyError,
    onClearPicked: () => setPickedPlaylist(null),
  });

  const externalImport = useMutation({
    mutationFn: (runImport: () => Promise<{ alreadyAdded: boolean }>) => runImport(),
  });
  const shareImport = useMutation({
    mutationFn: (json: InferRequestType<typeof shareLinksClient.import.$post>["json"]) =>
      parseResponse(shareLinksClient.import.$post({ json })),
  });
  const fileImport = useMutation({
    mutationFn: (
      json: InferRequestType<(typeof staticPlaylistsClient)["static-playlists"]["$post"]>["json"],
    ) => parseResponse(staticPlaylistsClient["static-playlists"].$post({ json })),
  });

  const importing = [externalImport.isPending, shareImport.isPending, fileImport.isPending].some(
    Boolean,
  );
  const preview = resolveImportPreviewData({
    source,
    pluginId,
    linkPreview,
    previewQuery: queries.previewQuery,
    sharePreview: queries.sharePreview,
    filePlaylist,
    pickedPlaylist,
  });
  const playlistName = playlistNameDraft ?? preview.selectedPlaylist?.name ?? "";

  const playlists = resolveActiveSourcePlaylists({
    source,
    spotifyPlaylists: queries.spotifyPlaylistsQuery.data?.playlists,
    listenBrainzConnected: queries.listenBrainzStatus.connected,
    listenBrainzPlaylists: queries.listenBrainzPlaylistsQuery.data?.playlists,
    lastfmPlaylists: queries.lastfmPlaylistsQuery.data?.playlists,
  });
  const filteredPlaylists = useMemo(() => {
    const query = playlistQuery.trim().toLowerCase();
    return query
      ? playlists.filter((playlist) => playlist.name.toLowerCase().includes(query))
      : playlists;
  }, [playlistQuery, playlists]);

  const selectSource = (nextSource: ImportSource) => {
    setSource(nextSource);
    setPlaylistQuery("");
    setPickedPlaylist(null);
    setPlaylistNameDraft(null);
    setYoutubeUrl("");
    linkPreview.reset();
    setFilePlaylist(null);
    setFileError("");
    setShareUrl("");
    setRequestedShareUrl("");
  };

  const loadLastfmPlaylists = (requestedUsername: string) => {
    const username = String(requestedUsername || "").trim();
    if (!username) return;
    setLastfmUsernameDraft(username);
    setLastfmRequestedUsername(username);
    if (username === lastfmRequestedUsername && queries.lastfmPlaylistsQuery.isError) {
      void queries.lastfmPlaylistsQuery.refetch();
    }
  };

  const changeLastfmUsername = () => {
    setLastfmRequestedUsername("");
    setLastfmUsernameDraft("");
    setPickedPlaylist(null);
  };

  const handlePreviewYoutube = () => {
    const url = youtubeUrl.trim();
    if (!url || preview.previewLoading || importing) return;
    setPlaylistNameDraft(null);
    linkPreview.mutate(importReference(source, { id: url, name: "" }, ""), {
      onError: (error) => {
        if (!pluginId)
          showError?.(getApiErrorMessage(error, "Failed to preview YouTube Music playlist"));
      },
    });
  };

  const handleImportExternal = () => {
    if (!preview.selectedPlaylist?.id || importing) return;
    const baseName = String(playlistName || preview.selectedPlaylist.name || "").trim();
    if (!baseName) {
      showError?.("Playlist name is required");
      return;
    }
    const finalName = reserveUniqueName(new Set(reservedNameKeys), baseName);
    const providerLabel = resolveImportProviderLabel(source, pluginImportList);
    const selected = preview.selectedPlaylist;
    const runImport = () =>
      parseResponse(
        importApi.$post(
          {
            json: {
              ...importReference(source, selected, queries.lastfmUsername),
              name: finalName,
              externalName: selected.name,
              syncEnabled: syncIntervalHours > 0,
              syncIntervalHours,
              keepRemovedTracks,
            },
          },
          { fetch: externalImportFetch },
        ),
      );
    externalImport.mutate(runImport, {
      onSuccess: ({ alreadyAdded }) => {
        showSuccess?.(
          alreadyAdded
            ? `${selected.name} is already in your Library`
            : `Queued import of ${finalName} from ${providerLabel}`,
        );
        onImported?.();
        onClose();
      },
      onError: (error) => {
        handleSpotifyError(error);
        showError?.(getApiErrorMessage(error, `Failed to import ${providerLabel} playlist`));
      },
    });
  };

  const handleChooseFile = async (file: File | undefined) => {
    if (!file) return;
    setPlaylistNameDraft(null);
    const { name, tracks, skipped } = parseM3u(await file.text());
    if (!tracks.length) {
      setFilePlaylist(null);
      setFileError("No tracks with an artist and title in this file.");
      return;
    }
    setFileError("");
    setFilePlaylist({ name: name || file.name.replace(/\.m3u8?$/i, ""), tracks, skipped });
  };

  const handleImportFile = () => {
    if (!filePlaylist || importing) return;
    const baseName = String(playlistName || filePlaylist.name).trim();
    if (!baseName) {
      showError?.("Playlist name is required");
      return;
    }
    const name = reserveUniqueName(new Set(reservedNameKeys), baseName);
    fileImport.mutate(
      {
        name,
        sourceName: "M3U file",
        tracks: filePlaylist.tracks,
        downloadMissing: fileDownloadMissing,
      },
      {
        onSuccess: () => {
          showSuccess?.(`Queued import of ${name}`);
          onImported?.();
          onClose();
        },
        onError: (error) => {
          showError?.(getApiErrorMessage(error, "Could not import this file."));
        },
      },
    );
  };

  const handleLoadShare = () => {
    const url = shareUrl.trim();
    if (!url || importing) return;
    setPlaylistNameDraft(null);
    setRequestedShareUrl(url);
    if (url === requestedShareUrl) void queries.sharePreview.refetch();
  };

  const handleChangeShare = () => {
    setRequestedShareUrl("");
    setPlaylistNameDraft(null);
    setShareFiles(false);
  };

  const handleImportShare = () => {
    if (!preview.sharedPlaylist || importing) return;
    const baseName = String(playlistName || preview.sharedPlaylist.manifest.title).trim();
    if (!baseName) {
      showError?.("Playlist name is required");
      return;
    }
    const name = reserveUniqueName(new Set(reservedNameKeys), baseName);
    shareImport.mutate(
      {
        url: preview.sharedPlaylist.url,
        name,
        sync: shareSync,
        includeFiles: !shareSync && shareFiles && preview.sharedPlaylist.canDownload,
      },
      {
        onSuccess: () => {
          showSuccess?.(`Queued import of ${name}`);
          onImported?.();
          onClose();
        },
        onError: (error) => {
          showError?.(getApiErrorMessage(error, "Could not import this share."));
        },
      },
    );
  };

  const { canImport, importCount } = resolveImportReadyState({
    source,
    sharedPlaylist: preview.sharedPlaylist,
    filePlaylist,
    selectedPlaylist: preview.selectedPlaylist,
    previewTrackCount: preview.previewTrackCount,
    previewLoading: preview.previewLoading,
  });

  const clearSelection = () => {
    setPlaylistNameDraft(null);
    if (preview.usesLinkPreview) linkPreview.reset();
    else if (source === "aurral") handleChangeShare();
    else if (source === "file") setFilePlaylist(null);
    else setPickedPlaylist(null);
  };

  const handleImportAction = () => {
    if (source === "aurral") return handleImportShare();
    if (source === "file") return handleImportFile();
    return handleImportExternal();
  };

  const renderSelected = () => {
    if (source === "aurral" && preview.sharedPlaylist) {
      return (
        <SelectedShareImportView
          playlistName={playlistName}
          importing={importing}
          sharedPlaylist={preview.sharedPlaylist}
          shareSync={shareSync}
          shareFiles={shareFiles}
          onChangeName={setPlaylistNameDraft}
          onChangeShareSync={setShareSync}
          onChangeShareFiles={setShareFiles}
        />
      );
    }
    if (source === "file" && filePlaylist) {
      return (
        <SelectedFileImportView
          playlistName={playlistName}
          importing={importing}
          filePlaylist={filePlaylist}
          fileDownloadMissing={fileDownloadMissing}
          onChangeName={setPlaylistNameDraft}
          onChangeDownloadMissing={setFileDownloadMissing}
        />
      );
    }
    return (
      <SelectedExternalImportView
        source={source}
        playlistName={playlistName}
        importing={importing}
        allowSync={pluginImportList?.sync !== false}
        syncIntervalHours={syncIntervalHours}
        keepRemovedTracks={keepRemovedTracks}
        previewTracks={preview.previewTracks}
        previewTrackCount={preview.previewTrackCount}
        previewSkipped={preview.previewSkipped}
        previewLoading={preview.previewLoading}
        onChangeName={setPlaylistNameDraft}
        onChangeSyncInterval={setSyncIntervalHours}
        onChangeKeepRemoved={setKeepRemovedTracks}
      />
    );
  };

  const renderSource = () => {
    const connectPane = ImportSourceConnectPane({
      source,
      pluginId,
      pluginImportList,
      fileError,
      shareError: preview.shareError,
      shareUrl,
      shareFetching: queries.sharePreview.isFetching,
      linkError: preview.linkError,
      youtubeUrl,
      previewLoading: preview.previewLoading,
      spotifyConnected: queries.spotifyStatus.connected,
      spotifyLoading: queries.spotifyLoading,
      listenBrainzConnected: queries.listenBrainzStatus.connected,
      listenBrainzLoading: queries.listenBrainzLoading,
      lastfmUsername: queries.lastfmUsername,
      lastfmUsernameDraft,
      lastfmLoading: queries.lastfmLoading,
      importing,
      onChooseFile: (file) => void handleChooseFile(file),
      onChangeShareUrl: setShareUrl,
      onLoadShare: handleLoadShare,
      onChangeYoutubeUrl: (value) => {
        setYoutubeUrl(value);
        setPlaylistNameDraft(null);
        linkPreview.reset();
      },
      onPreviewYoutube: handlePreviewYoutube,
      onConnectSpotify: () => (HOSTED ? continueOnServer() : queries.connectSpotify.mutate()),
      onClose,
      onChangeLastfmDraft: setLastfmUsernameDraft,
      onLoadLastfm: loadLastfmPlaylists,
    });
    if (connectPane) return connectPane;

    const { listLoading, displayName } = resolveConnectedAccountMeta({
      source,
      sourceLabel,
      spotifyLoading: queries.spotifyLoading,
      listenBrainzLoading: queries.listenBrainzLoading,
      lastfmLoading: queries.lastfmLoading,
      spotifyDisplayName: queries.spotifyStatus.displayName,
      listenBrainzDisplayName: queries.listenBrainzStatus.displayName,
      lastfmUsername: queries.lastfmUsername,
    });

    return (
      <>
        <SettingsGroup>
          <SettingsRow label={`Signed in as ${displayName}`}>
            <SourceAccountActionButton
              source={source}
              spotifyLoading={queries.spotifyLoading}
              lastfmLoading={queries.lastfmLoading}
              importing={importing}
              onDisconnectSpotify={() => queries.disconnectSpotifyAccount.mutate()}
              onChangeLastfm={changeLastfmUsername}
            />
          </SettingsRow>
        </SettingsGroup>
        <SettingsGroup
          title={source === "lastfm" ? "Stations" : "Playlists"}
          note={source === "listenbrainz" ? "Weekly playlists use the latest week." : undefined}
        >
          {playlists.length > 0 ? (
            <div>
              <input
                type="search"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="input"
                placeholder="Search playlists"
                aria-label="Search playlists"
                value={playlistQuery}
                onChange={(event) => setPlaylistQuery(event.target.value)}
                disabled={importing}
              />
            </div>
          ) : null}
          <ConnectedPlaylistsBody
            listLoading={listLoading}
            playlistsCount={playlists.length}
            filteredPlaylists={filteredPlaylists}
            importing={importing}
            onSelectPlaylist={(playlist) => {
              setPickedPlaylist(playlist);
              setPlaylistNameDraft(null);
            }}
          />
        </SettingsGroup>
      </>
    );
  };

  const selected = preview.selectedPlaylist;
  const paneHeader = buildImportPaneHeader(selected, sourceLabel, clearSelection, () =>
    setView("nav"),
  );
  return (
    <SettingsShell
      label="Import"
      view={view}
      onClose={onClose}
      closeDisabled={importing}
      nav={
        <PlaylistImportNav
          importSources={importSources}
          source={source}
          importing={importing}
          onSelectSource={(nextSource) => {
            if (nextSource !== source) selectSource(nextSource);
            setView("pane");
          }}
        />
      }
    >
      <SettingsPane
        {...paneHeader}
        closeLabel="Close import"
        onClose={onClose}
        closeDisabled={importing}
        actions={
          <ImportPaneActionButton
            selected={Boolean(selected)}
            importing={importing}
            canImport={canImport}
            importCount={importCount}
            onClick={handleImportAction}
          />
        }
      >
        {selected ? renderSelected() : renderSource()}
      </SettingsPane>
    </SettingsShell>
  );
}
