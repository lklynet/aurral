import { hasPermission } from "../../../lib/permissions.ts";
import { randomUUID } from "node:crypto";
import { staticPlaylistJobs } from "../playlists/playlistJobs.ts";
import { db } from "../../config/db-sqlite.ts";
import type { LibraryTracksRow } from "../../db/rows.ts";
import {
  findSharedTrack,
  parseShareManifest,
  type SharedTrack,
} from "../../../lib/shareManifest.ts";
import { getLibraryForTrackMatches } from "../libraryQueryService.ts";
import { selectCanonicalFile } from "../canonicalFileSelector.ts";
import {
  buildFallbackIdentityKey,
  buildIdentityKey,
  getLibraryMediaFile,
  linkLibraryAlbumTrack,
  upsertLibraryAlbum,
  upsertLibraryArtist,
  upsertLibraryTrack,
} from "../libraryMediaStore.ts";
import { getLibraryManagementEntry, setLibraryManagement } from "../libraryManagementStore.ts";
import { downloadTracker } from "../downloadJobs/downloadTracker.ts";
import { classifyLibraryFileQuality } from "../qualityProfile.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import { playlistManager } from "../playlists/playlistManager.ts";
import { recordTrackJobQueued } from "../aurralHistoryService.ts";
import { userOps } from "../../db/helpers/index.ts";
import { loadRemoteShare } from "./remote.ts";
import { saveShareDownload, getShareDownload } from "./downloadStore.ts";
import { findQueuedLibraryTrackJob } from "../libraryTrackRequests.ts";
import { albumPath } from "../../../lib/albumPath.ts";

export function toImportTrack(track: SharedTrack) {
  return { ...track, trackName: track.title, albumName: track.albumTitle };
}

function albumTitleMatches(
  library: ReturnType<typeof getLibraryForTrackMatches>,
  entry: ReturnType<typeof getLibraryForTrackMatches>["tracks"][number],
  albumTitle: string,
) {
  const target = albumTitle.toLowerCase();
  return entry.albums.some((album) =>
    library.albums.some(
      (release) => release.id === album.albumId && release.title.toLowerCase() === target,
    ),
  );
}

export function findShareLocalFiles(tracks: SharedTrack[]) {
  const library = getLibraryForTrackMatches({
    availableOnly: true,
    mbids: tracks.map((track) => track.trackMbid),
    titles: tracks.map((track) => track.title),
  });
  return tracks.map((track) => {
    const local = library.tracks.find(
      (entry) =>
        (track.trackMbid
          ? track.trackMbid === entry.mbid
          : track.title.toLowerCase() === entry.title.toLowerCase() &&
            track.artistName.toLowerCase() === (entry.artistName || "").toLowerCase() &&
            (!track.albumTitle || albumTitleMatches(library, entry, track.albumTitle))) &&
        entry.files.some(
          (file) => file.available && file.source !== "flow" && file.source !== "friend",
        ),
    );
    return (
      selectCanonicalFile(
        local?.files.filter(
          (file) => file.available && file.source !== "flow" && file.source !== "friend",
        ) || [],
      ) || null
    );
  });
}

function retainUnmonitored(kind: string, id: number) {
  if (!getLibraryManagementEntry(kind, id))
    setLibraryManagement({
      entityKind: kind,
      entityId: id,
      monitorMode: "none",
    });
}

function saveArtist(name: string, mbid: string | null) {
  const artist = upsertLibraryArtist({
    identityKey: mbid ? buildIdentityKey("mbid", mbid) : buildFallbackIdentityKey("artist", name),
    mbid,
    name,
  });
  retainUnmonitored("artist", artist.id);
  return artist;
}

function resolveSharedAlbumIdentityKey(artistIdentityKey: string | null, track: SharedTrack) {
  if (track.albumMbid) return buildIdentityKey("release-group", track.albumMbid);
  if (track.releaseMbid) return buildIdentityKey("album", track.releaseMbid);
  return buildFallbackIdentityKey("album", artistIdentityKey, track.albumTitle || "Singles");
}

function saveTrack(track: SharedTrack) {
  const artist = saveArtist(track.albumArtistName, track.artistMbid);
  const album = upsertLibraryAlbum({
    identityKey: resolveSharedAlbumIdentityKey(artist.identity_key, track),
    artistId: artist.id,
    title: track.albumTitle || "Singles",
    mbid: track.releaseMbid,
    releaseGroupMbid: track.albumMbid,
    albumArtist: track.albumArtistName,
  });
  retainUnmonitored("album", album.id);
  const identityKey = track.trackMbid
    ? buildIdentityKey("recording", track.trackMbid)
    : buildFallbackIdentityKey(
        "track",
        album.identity_key,
        track.discNumber,
        track.trackNumber || 0,
        track.title,
      );
  const existing = db
    .prepare<[string | null], Pick<LibraryTracksRow, "monitored">>(
      "SELECT monitored FROM library_tracks WHERE identity_key = ?",
    )
    .get(identityKey);
  const saved = upsertLibraryTrack({
    identityKey,
    mbid: track.trackMbid,
    title: track.title,
    artistName: track.artistName,
    monitored: existing?.monitored === 1,
  });
  linkLibraryAlbumTrack({
    albumId: album.id,
    trackId: saved.id,
    trackNumber: track.trackNumber || 0,
    discNumber: track.discNumber,
    keepPosition: true,
  });
  return { artist, album, track: saved };
}

type LocalShareFile = ReturnType<typeof findShareLocalFiles>[number];
type RemoteShareResult = Awaited<ReturnType<typeof loadRemoteShare>>;

function findRemoteTrackFile(remote: RemoteShareResult | null, track: SharedTrack) {
  const remoteTracks = remote?.files?.tracks ?? [];
  if (track.path) return remoteTracks.find((entry) => entry.path === track.path);
  return findSharedTrack(remoteTracks, track);
}

function createOrReuseShareJob({
  track,
  input,
  local,
  queued,
  playlistId,
  includeFiles,
  remoteUrl,
  remoteTrackPath,
  jobIds,
}: {
  track: SharedTrack;
  input: ReturnType<typeof toImportTrack>;
  local: LocalShareFile;
  queued: ReturnType<typeof findQueuedLibraryTrackJob>;
  playlistId: string | null;
  includeFiles: boolean;
  remoteUrl: string | null;
  remoteTrackPath: string | null;
  jobIds: string[];
}) {
  const cause = { kind: "share", playlistId: null } as const;
  if (queued) {
    downloadTracker.setStartedByPlaylist(queued.id, null);
    downloadTracker.setPending(queued.id, null, { cause });
  }
  const jobId =
    queued?.id ??
    downloadTracker.addJob(input, "library", {
      startedByPlaylist: local ? null : playlistId,
      cause,
    });
  if (!jobId) throw new Error("The shared track is incomplete.");
  if (local) {
    const media = getLibraryMediaFile(local);
    downloadTracker.setDone(jobId, local.path, track.albumTitle, null, {
      reusedLibraryFile: true,
      quality: media && classifyLibraryFileQuality(media),
    });
  } else if (includeFiles && remoteTrackPath && remoteUrl) {
    saveShareDownload(jobId, remoteUrl, remoteTrackPath);
    downloadTracker.updateDownloadMetadata(jobId, { downloadSource: "share" });
    jobIds.push(jobId);
  } else {
    downloadTracker.setSaved(jobId);
  }
  return { ...input, canonicalJobId: jobId, membershipId: randomUUID() };
}

function resolveLibraryShareJobInput({
  track,
  input,
  local,
  includeFiles,
  remote,
}: {
  track: SharedTrack;
  input: ReturnType<typeof toImportTrack>;
  local: LocalShareFile;
  includeFiles: boolean;
  remote: RemoteShareResult | null;
}) {
  if (!includeFiles || local) return null;
  const file = findRemoteTrackFile(remote, track);
  const queued = findQueuedLibraryTrackJob(input);
  if (!file?.path || (queued && queued.status !== "saved")) return null;
  return { queued, remoteTrackPath: file.path };
}

function importSingleShareTrack({
  manifestKind,
  track,
  local,
  includeFiles,
  remote,
  playlistId,
  jobIds,
  setTo,
}: {
  manifestKind: string;
  track: SharedTrack;
  local: LocalShareFile;
  includeFiles: boolean;
  remote: RemoteShareResult | null;
  playlistId: string | null;
  jobIds: string[];
  setTo: (nextTo: string) => void;
}) {
  const input = toImportTrack(track);
  if (manifestKind !== "playlist") {
    const saved = saveTrack(track);
    if (manifestKind === "track") {
      setTo(albumPath(saved.album.release_group_mbid || saved.album.id));
    }
    const jobTarget = resolveLibraryShareJobInput({ track, input, local, includeFiles, remote });
    if (!jobTarget) return input;
    return createOrReuseShareJob({
      track,
      input,
      local,
      queued: jobTarget.queued,
      playlistId,
      includeFiles,
      remoteUrl: remote?.url ?? null,
      remoteTrackPath: jobTarget.remoteTrackPath,
      jobIds,
    });
  }
  const file = findRemoteTrackFile(remote, track);
  return createOrReuseShareJob({
    track,
    input,
    local,
    queued: null,
    playlistId,
    includeFiles,
    remoteUrl: remote?.url ?? null,
    remoteTrackPath: file?.path ?? null,
    jobIds,
  });
}

function pickUniquePlaylistName(
  owner: NonNullable<ReturnType<typeof userOps.getUserById>>,
  requestedName: string,
) {
  const names = new Set(
    [
      ...flowPlaylistConfig.getStaticPlaylistsForUser(owner),
      ...flowPlaylistConfig.getFlowsForUser(owner),
    ].map((entry) => entry.name.toLowerCase()),
  );
  let name = requestedName;
  for (let copy = 2; names.has(name.toLowerCase()); copy += 1) {
    name = `${requestedName} (${copy})`;
  }
  return name;
}

function saveShareRootEntity(
  manifest: NonNullable<ReturnType<typeof parseShareManifest>>,
  includeFiles: boolean,
  setTo: (nextTo: string) => void,
) {
  if (manifest.kind === "artist") {
    const artist = saveArtist(manifest.artistName, manifest.artistMbid);
    setTo(`/library/artist/${artist.id}`);
    return includeFiles;
  }
  if (manifest.kind === "album") {
    const artist = saveArtist(manifest.artistName, manifest.artistMbid);
    const album = upsertLibraryAlbum({
      identityKey: manifest.albumMbid
        ? buildIdentityKey("release-group", manifest.albumMbid)
        : buildFallbackIdentityKey("album", artist.identity_key, manifest.title),
      artistId: artist.id,
      title: manifest.title,
      releaseGroupMbid: manifest.albumMbid,
    });
    retainUnmonitored("album", album.id);
    setTo(albumPath(manifest.albumMbid || album.id));
  }
  return true;
}

function enqueuePendingPlaylistShareJobs(
  playlist: NonNullable<ReturnType<typeof flowPlaylistConfig.getStaticPlaylist>>,
) {
  for (const job of staticPlaylistJobs(playlist)) {
    if (job.status === "pending" && getShareDownload(job.id)) {
      downloadTracker.enqueueDownloadPipeline(job.id);
    }
  }
}

function runShareImportTransaction({
  manifest,
  owner,
  payload,
  includeFiles,
  remote,
  playlistId,
}: {
  manifest: NonNullable<ReturnType<typeof parseShareManifest>>;
  owner: NonNullable<ReturnType<typeof userOps.getUserById>>;
  payload: Record<string, unknown>;
  includeFiles: boolean;
  remote: RemoteShareResult | null;
  playlistId: string | null;
}) {
  const localFiles = findShareLocalFiles(manifest.tracks);
  const state = {
    to: "/library",
    playlist: null as ReturnType<typeof flowPlaylistConfig.createStaticPlaylist> | null,
  };
  const jobIds: string[] = [];
  db.transaction(() => {
    const shouldSaveTracks = saveShareRootEntity(manifest, includeFiles, (nextTo) => {
      state.to = nextTo;
    });
    const savedTracks = shouldSaveTracks
      ? manifest.tracks.map((track, index) =>
          importSingleShareTrack({
            manifestKind: manifest.kind,
            track,
            local: localFiles[index] ?? null,
            includeFiles,
            remote,
            playlistId,
            jobIds,
            setTo: (nextTo) => {
              state.to = nextTo;
            },
          }),
        )
      : [];
    if (manifest.kind !== "playlist") return;
    state.playlist = flowPlaylistConfig.createStaticPlaylist({
      id: String(payload.playlistId),
      name: pickUniquePlaylistName(owner, String(payload.name || manifest.title)),
      ownerUserId: owner.id,
      sourceName: "Aurral share",
      tracks: savedTracks,
    });
    state.to = `/library/playlists/${state.playlist.id}`;
  })();
  return { to: state.to, playlist: state.playlist, jobIds };
}

async function loadRemoteShareIfNeeded(includeFiles: boolean, url: unknown) {
  if (!includeFiles) return null;
  const remote = await loadRemoteShare(url);
  if (!remote.files) {
    throw new Error("The sender's files are unavailable or downloads are no longer allowed.");
  }
  return remote;
}

export function shareImportPermission(kind: string) {
  if (kind === "playlist") return "accessPlaylists";
  if (kind === "artist") return "addArtist";
  return "addAlbum";
}

export async function importShare(payload: Record<string, unknown>) {
  const manifest = parseShareManifest(payload.manifest);
  const owner = userOps.getUserById(Number(payload.ownerUserId));
  if (!manifest || owner?.status !== "active") return { skipped: true };
  const includeFiles = payload.includeFiles === true;
  if (includeFiles && !hasPermission(owner, "addAlbum")) return { skipped: true };
  if (!hasPermission(owner, shareImportPermission(manifest.kind))) return { skipped: true };
  const remote = await loadRemoteShareIfNeeded(includeFiles, payload.url);
  const playlistId = manifest.kind === "playlist" ? String(payload.playlistId) : null;
  const existingPlaylist = playlistId ? flowPlaylistConfig.getStaticPlaylist(playlistId) : null;
  if (existingPlaylist) {
    enqueuePendingPlaylistShareJobs(existingPlaylist);
    return { to: `/library/playlists/${existingPlaylist.id}` };
  }
  const { to, playlist, jobIds } = runShareImportTransaction({
    manifest,
    owner,
    payload,
    includeFiles,
    remote,
    playlistId,
  });
  for (const jobId of jobIds) {
    recordTrackJobQueued(downloadTracker.getJob(jobId), owner);
    downloadTracker.enqueueDownloadPipeline(jobId);
  }
  if (playlist) playlistManager.requestPlaylistSync([playlist.id]);
  return { to, downloaded: jobIds.length };
}
