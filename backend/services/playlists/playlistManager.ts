import path from "path";
import fs from "fs/promises";
import { constants as fsConstants } from "fs";
import { asAppError } from "../../../lib/errors.ts";
import { withPlaylistMutationLock } from "../downloadJobs/downloadLocks.ts";
import { hasNewPlaylistAudio } from "./smartOrganize.ts";
import { flowPlaylistConfig } from "./flowPlaylistConfig.ts";
import { downloadTracker } from "../downloadJobs/downloadTracker.ts";
import { writePlaylistArtworkWebpFromBuffer } from "../playlistArtwork.ts";
import { browseCoverFile } from "../discovery/browseCovers.ts";
import {
  playlistCoverColorFor,
  playlistLayoutForMixId,
  type PlaylistCoverLayout,
} from "../playlistCoverTemplates.ts";
import {
  playlistArtistSignature,
  readPlaylistImageBuffer,
  renderPickedPlaylistCover,
  shufflePlaylistCover,
  writeGeneratedPlaylistArtwork,
  type PlaylistCoverPick,
} from "../playlistArtworkGenerator.ts";
import {
  getPlaylistArtworkState,
  setPlaylistArtworkState,
  type PlaylistArtworkStyle,
  type PlaylistArtworkState,
} from "../playlistArtworkState.ts";
import { AURRAL_FLOWS_DIR, PLAYLIST_FILES_DIR, resolveDownloadRoot } from "../downloadPaths.ts";
import { scheduleLibraryScan } from "../libraryScanWorker.ts";
import { withLock } from "../jobs/queue.ts";
import { enqueueSystemTask } from "../jobs/systemTasks.ts";
import { collectPlaylistFileTracks } from "./playlistFileTracks.ts";
import {
  buildPlaylistFile,
  PLAYLIST_FILE_EXTENSION,
  playlistDisplayNames,
  readWrittenPlaylistFiles,
  sanitizePlaylistFileName,
  saveWrittenPlaylistFiles,
  writePlaylistFile,
} from "./playlistFiles.ts";
import { hasPendingPlexUploads, removePlaylistsFromPlex, sendPlaylistsToPlex } from "../plex.ts";
import { emitPluginEvent } from "../plugins/pluginEvents.ts";

const ARTWORK_FILE_EXTENSIONS = [".webp", ".jpg", ".png"];
const ARTWORK_SUPPRESS_SUFFIX = ".no-artwork";
const PLAYLIST_SYNC_KIND = "playback-playlist-sync";
const PLEX_RETRY_KIND = "plex-playlist-retry";
const PLAYLIST_SYNC_DELAY_SECONDS = 2;
// Jellyfin misses tracks that it indexes in the same pass as the playlist
// file, so each changed file is written once more after servers catch up.
const PLAYLIST_REWRITE_DELAY_SECONDS = 180;
const LIBRARY_DOWNLOADS_ID = "library";

const playlistTitle = (fileName: string) => fileName.slice(0, -PLAYLIST_FILE_EXTENSION.length);

const stringList = (value: unknown) =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : null;

function mergeEntityIds(left: string[] | null | undefined, right: string[] | null | undefined) {
  if (left == null || right == null) return null;
  return [...new Set([...left, ...right])];
}

async function placeAnalyzedTracks({ id, smartOrganize }: { id: string; smartOrganize: boolean }) {
  if (!smartOrganize || !hasNewPlaylistAudio(id)) return;
  await withPlaylistMutationLock(id, () => {
    const playlist = flowPlaylistConfig.getStaticPlaylist(id, true);
    if (playlist?.smartOrganize) flowPlaylistConfig.savePlaylistOrder(playlist, true);
  });
}

export class PlaylistManager {
  declare downloadRoot: string;
  declare libraryRoot: string;

  constructor(downloadRoot = resolveDownloadRoot()) {
    this.downloadRoot = resolveDownloadRoot(downloadRoot);
    this.libraryRoot = path.join(this.downloadRoot, PLAYLIST_FILES_DIR);
  }

  _getPlaylistBaseName(playlistName: string) {
    return sanitizePlaylistFileName(playlistName);
  }

  requestPlaylistSync(
    entityIds: readonly unknown[] | null = null,
    { rewrite = false }: { rewrite?: boolean } = {},
  ) {
    const ids =
      entityIds == null
        ? null
        : [
            ...new Set(
              entityIds
                .map((id) => String(id ?? "").trim())
                .filter((id) => id && id !== LIBRARY_DOWNLOADS_ID),
            ),
          ];
    if (ids?.length === 0) return;
    const delaySeconds = rewrite ? PLAYLIST_REWRITE_DELAY_SECONDS : PLAYLIST_SYNC_DELAY_SECONDS;
    enqueueSystemTask(
      { kind: PLAYLIST_SYNC_KIND, entityIds: ids, rewrite },
      {
        delayMs: delaySeconds * 1000,
        mergeDelayMs: rewrite ? undefined : 0,
        mergeInto: (waiting) =>
          (waiting.rewrite === true) === rewrite
            ? {
                ...waiting,
                kind: PLAYLIST_SYNC_KIND,
                entityIds: mergeEntityIds(stringList(waiting.entityIds), ids),
              }
            : null,
      },
    );
  }

  _playlistEntities() {
    return [...flowPlaylistConfig.getFlows(), ...flowPlaylistConfig.getStaticPlaylists()];
  }

  async _removeRenamedPlaylistFiles(
    ids: string[],
    renamed: Set<string>,
    written: Record<string, string>,
  ) {
    const removed: string[] = [];
    for (const id of ids) {
      await this._relocateArtwork(id);
      const file = written[id];
      if (!renamed.has(id) || file === undefined) continue;
      await fs.rm(path.join(this.libraryRoot, file), { force: true });
      removed.push(playlistTitle(file));
      delete written[id];
    }
    return removed;
  }

  _resolveSyncEntity(id: string) {
    const flow = flowPlaylistConfig.getFlow(id);
    const entity = flow?.enabled ? flow : flowPlaylistConfig.getStaticPlaylist(id);
    return { flow, entity };
  }

  async _writeSinglePlaylistFile(
    id: string,
    names: Map<string, string>,
    fileName: string | null,
    rewrite: boolean,
    written: Record<string, string>,
  ) {
    const { flow, entity } = this._resolveSyncEntity(id);
    if (flow && !flow.enabled) {
      await this._ensureFlowArtwork(flow.id, names.get(id) ?? flow.name, "Flow");
    }
    if (!entity || !fileName) return null;
    await this._ensureFlowArtwork(id, names.get(id) ?? entity.name, flow ? "Flow" : "Playlist");
    if ("smartOrganize" in entity) await placeAnalyzedTracks(entity);
    const tracks = await collectPlaylistFileTracks(id);
    const filePath = path.join(this.libraryRoot, fileName);
    const content = buildPlaylistFile(tracks, {
      directory: this.libraryRoot,
      relativeRoot: this.downloadRoot,
    });
    const wrote = await writePlaylistFile(filePath, content, { force: rewrite });
    written[id] = fileName;
    if (!wrote) return null;
    const title = playlistTitle(fileName);
    if (!rewrite) {
      emitPluginEvent("playlist.changed", {
        playlist: {
          id,
          name: entity.name,
          title,
          kind: flow ? "flow" : "playlist",
          file: filePath,
          tracks,
        },
      });
    }
    return { title, path: filePath, empty: !tracks.length };
  }

  async syncPlaylists({
    entityIds = null,
    rewrite = false,
  }: { entityIds?: string[] | null; rewrite?: boolean } = {}) {
    const written = readWrittenPlaylistFiles();
    const entities = this._playlistEntities();
    const names = playlistDisplayNames(entities);
    const fileNameOf = (id: string) => {
      const flow = flowPlaylistConfig.getFlow(id);
      const entity = flow?.enabled ? flow : flowPlaylistConfig.getStaticPlaylist(id);
      return entity
        ? `${sanitizePlaylistFileName(names.get(id) ?? entity.name)}${PLAYLIST_FILE_EXTENSION}`
        : null;
    };
    const renamed = new Set(Object.keys(written).filter((id) => written[id] !== fileNameOf(id)));
    const ids = [...new Set([...(entityIds ?? entities.map((entity) => entity.id)), ...renamed])];
    const removed = await this._removeRenamedPlaylistFiles(ids, renamed, written);
    const changed: string[] = [];
    const uploads: { title: string; path: string; empty: boolean }[] = [];
    for (const id of ids) {
      const upload = await this._writeSinglePlaylistFile(
        id,
        names,
        fileNameOf(id),
        rewrite,
        written,
      );
      if (upload) {
        changed.push(id);
        uploads.push(upload);
      }
    }
    saveWrittenPlaylistFiles(written);
    for (const name of removed) emitPluginEvent("playlist.removed", { playlist: { title: name } });
    await sendPlaylistsToPlex(this.downloadRoot, { upload: uploads, remove: removed });
    if (changed.length && !rewrite) this.requestPlaylistSync(changed, { rewrite: true });
  }

  requestPlexUpload() {
    enqueueSystemTask({ kind: PLAYLIST_SYNC_KIND, entityIds: null, rewrite: true });
  }

  requestPlexRetry() {
    if (hasPendingPlexUploads())
      enqueueSystemTask({ kind: PLEX_RETRY_KIND }, { dedupeKey: PLEX_RETRY_KIND });
  }

  async removePlaylistsFromPlex() {
    await removePlaylistsFromPlex(Object.values(readWrittenPlaylistFiles()).map(playlistTitle));
  }

  scheduleScanLibrary(force = false) {
    return scheduleLibraryScan({ force, includeReadOnly: false });
  }

  _rememberArtwork(playlistId: string, state: PlaylistArtworkState) {
    setPlaylistArtworkState(playlistId, {
      ...state,
      baseName: this._resolveArtworkBase(playlistId)?.baseName || null,
    });
  }

  _artworkNeedsRelocation(playlistId: string, state: PlaylistArtworkState | null) {
    const resolved = this._resolveArtworkBase(playlistId);
    if (!resolved || !state?.baseName) return null;
    const relocatableModes = new Set(["original", "upload", "artist", "simple"]);
    if (!relocatableModes.has(state.mode)) return null;
    if (state.baseName !== resolved.baseName) return resolved;
    if (state.mode !== "artist" && state.mode !== "simple") return null;
    const title = this.getArtworkContextForPlaylistId(playlistId)?.title;
    return state.title != null && state.title !== title ? resolved : null;
  }

  async _redrawRelocatedArtwork(
    playlistId: string,
    state: PlaylistArtworkState & { mode: "artist" | "simple" },
    oldPath: string,
    newPath: string,
  ) {
    const title = this.getArtworkContextForPlaylistId(playlistId)?.title;
    const moved = oldPath !== newPath;
    if (!title) return;
    if (
      moved &&
      (await fs.access(newPath).then(
        () => true,
        () => false,
      ))
    ) {
      return;
    }
    try {
      const generated = await writeGeneratedPlaylistArtwork({
        outputPath: newPath,
        title,
        artists: this._artworkArtists(playlistId),
        layout: this._artworkLayout(playlistId),
        pick: this._artworkPick(playlistId, state.mode, state),
        keepPhoto: true,
      });
      if (moved) await fs.unlink(oldPath).catch(() => {});
      this._rememberArtwork(playlistId, { ...generated.state, flowRunAt: state.flowRunAt });
    } catch (error) {
      console.warn(
        `[PlaylistManager] Cover redraw after rename failed: ${asAppError(error)?.message}`,
      );
    }
  }

  async _relocateArtwork(playlistId: string) {
    if (!this._artworkNeedsRelocation(playlistId, getPlaylistArtworkState(playlistId))) return;
    await withLock(`playlist-artwork:${playlistId}`, async () => {
      const state = getPlaylistArtworkState(playlistId);
      const resolved = this._artworkNeedsRelocation(playlistId, state);
      if (!state?.baseName || !resolved) return;
      const oldPath = path.resolve(resolved.safeRoot, `${state.baseName}.webp`);
      const newPath = path.join(resolved.safeRoot, `${resolved.baseName}.webp`);
      if (path.dirname(oldPath) !== resolved.safeRoot) throw new Error("Invalid artwork path");
      if (state.mode === "artist" || state.mode === "simple") {
        await this._redrawRelocatedArtwork(
          playlistId,
          { ...state, mode: state.mode },
          oldPath,
          newPath,
        );
        return;
      }
      try {
        await fs.copyFile(oldPath, newPath, fsConstants.COPYFILE_EXCL);
        await fs.unlink(oldPath);
      } catch (error) {
        const code = asAppError(error)?.code;
        if (code === "EEXIST") return;
        if (code !== "ENOENT") throw error;
      }
      this._rememberArtwork(playlistId, state);
    });
  }

  _artworkArtists(playlistId: string) {
    return [
      ...(flowPlaylistConfig.getStaticPlaylist(playlistId)?.tracks || []),
      ...downloadTracker.getByPlaylistId(playlistId),
    ];
  }

  async _trySyncOriginalArtwork(
    playlistId: string,
    sourceUrl: string,
    hasExisting: boolean,
    state: PlaylistArtworkState | null,
  ) {
    if (hasExisting && state?.sourceUrl === sourceUrl) return true;
    try {
      await this._saveOriginalArtwork(playlistId, sourceUrl);
      return true;
    } catch (error) {
      console.warn(`[PlaylistManager] Original artwork unavailable: ${asAppError(error)?.message}`);
      return hasExisting;
    }
  }

  _shouldKeepExistingArtwork(
    hasExisting: boolean,
    state: PlaylistArtworkState | null,
    refreshFlow: boolean,
  ) {
    if (!hasExisting) return false;
    if (!state || state.mode === "upload" || state.mode === "simple") return true;
    return !refreshFlow && !state.fallbackSignature;
  }

  async _generateFallbackArtwork({
    playlistId,
    playlistName,
    artworkKind,
    baseName,
    state,
    sourceUrl,
    flowRunAt,
    artists,
  }: {
    playlistId: string;
    playlistName: string;
    artworkKind: string;
    baseName: string;
    state: PlaylistArtworkState | null;
    sourceUrl: string | null | undefined;
    flowRunAt: number | null;
    artists: ReturnType<PlaylistManager["_artworkArtists"]>;
  }) {
    const context = this.getArtworkContextForPlaylistId(playlistId);
    try {
      const generated = await writeGeneratedPlaylistArtwork({
        outputPath: path.join(this.libraryRoot, `${baseName}.webp`),
        title: context?.title || playlistName,
        artists,
        layout: this._artworkLayout(playlistId),
        previous: state,
        style: state?.mode === "simple" ? "simple" : "artist",
      });
      const nextState =
        sourceUrl && (!state || state.mode === "original")
          ? { ...generated.state, mode: "original" as const, flowRunAt }
          : { ...generated.state, flowRunAt };
      this._rememberArtwork(playlistId, nextState);
    } catch (error) {
      console.warn(
        `[PlaylistManager] ${artworkKind} artwork generation failed: ${asAppError(error)?.message}`,
      );
    }
  }

  _isFixedExistingArtwork(hasExisting: boolean, state: PlaylistArtworkState | null) {
    return hasExisting && (!state || state.mode === "upload" || state.mode === "simple");
  }

  _canReuseExistingArtwork(
    playlistId: string,
    hasExisting: boolean,
    state: PlaylistArtworkState | null,
    refreshFlow: boolean,
  ) {
    if (this._shouldKeepExistingArtwork(hasExisting, state, refreshFlow)) return null;
    const artists = this._artworkArtists(playlistId);
    if (
      hasExisting &&
      !refreshFlow &&
      state?.fallbackSignature === playlistArtistSignature(artists)
    ) {
      return null;
    }
    return artists;
  }

  async _syncOriginalArtworkIfApplicable(
    playlistId: string,
    sourceUrl: string | null | undefined,
    hasExisting: boolean,
    state: PlaylistArtworkState | null,
  ) {
    if (!sourceUrl || (state && state.mode !== "original")) return false;
    return this._trySyncOriginalArtwork(playlistId, sourceUrl, hasExisting, state);
  }

  async _loadArtworkRefreshContext(playlistId: string, initialArtworkUrl?: string | null) {
    const hasExisting = Boolean(await this.resolveArtworkFile(playlistId));
    const state = getPlaylistArtworkState(playlistId);
    const flowRunAt = flowPlaylistConfig.getFlow(playlistId)?.lastRunAt ?? null;
    const refreshFlow = state?.mode === "artist" && flowRunAt !== (state.flowRunAt ?? null);
    const persistedSourceUrl =
      flowPlaylistConfig.getStaticPlaylist(playlistId)?.importSource?.artworkUrl ?? null;
    const sourceUrl = persistedSourceUrl ?? (initialArtworkUrl || null);
    return { hasExisting, state, flowRunAt, refreshFlow, sourceUrl, persistedSourceUrl };
  }

  async _ensureArtworkLocked(
    playlistId: string,
    playlistName: string,
    artworkKind: string,
    initialArtworkUrl?: string | null,
  ) {
    await fs.mkdir(this.libraryRoot, { recursive: true });
    const baseName = this._getPlaylistBaseName(playlistName);
    if (await this._isArtworkGenerationSuppressed(path.resolve(this.libraryRoot), baseName)) {
      return;
    }
    const { hasExisting, state, flowRunAt, refreshFlow, sourceUrl, persistedSourceUrl } =
      await this._loadArtworkRefreshContext(playlistId, initialArtworkUrl);
    if (state?.mode === "removed" || this._isFixedExistingArtwork(hasExisting, state)) return;
    if (await this._syncOriginalArtworkIfApplicable(playlistId, sourceUrl, hasExisting, state)) {
      return;
    }
    const artists = this._canReuseExistingArtwork(playlistId, hasExisting, state, refreshFlow);
    if (!artists) return;
    await this._generateFallbackArtwork({
      playlistId,
      playlistName,
      artworkKind,
      baseName,
      state,
      sourceUrl: persistedSourceUrl,
      flowRunAt,
      artists,
    });
  }

  async _ensureFlowArtwork(
    playlistId: string,
    playlistName: string,
    artworkKind: string,
    initialArtworkUrl?: string | null,
  ) {
    return withLock(`playlist-artwork:${playlistId}`, () =>
      this._ensureArtworkLocked(playlistId, playlistName, artworkKind, initialArtworkUrl),
    );
  }

  async ensurePlaylistArtwork(entityId: string, initialArtworkUrl?: string | null) {
    const context = this.getArtworkContextForPlaylistId(entityId);
    if (!context) return;
    await this._ensureFlowArtwork(
      entityId,
      this.getPlaylistName(entityId),
      context.kind,
      initialArtworkUrl,
    ).catch((error) => {
      console.warn(`[PlaylistManager] Artwork generation failed: ${asAppError(error)?.message}`);
    });
  }

  async weeklyReset(playlistTypes: string[] | null = null) {
    const targets =
      playlistTypes && playlistTypes.length
        ? playlistTypes
        : flowPlaylistConfig.getFlows().map((flow) => flow.id);
    await fs
      .rm(path.join(this.downloadRoot, "_fallback"), { recursive: true, force: true })
      .catch(() => {});

    const flowsRoot = path.join(this.downloadRoot, AURRAL_FLOWS_DIR);
    const { keepPlaylistStarsInLibrary } = await import("../subsonicLibraryService.ts");
    for (const playlistType of targets) {
      keepPlaylistStarsInLibrary(playlistType);
      const flowDir = path.join(flowsRoot, playlistType);
      try {
        const { relocateSharedFilesBeforePlaylistRemoval } =
          await import("../downloadJobs/fileReuse.ts");
        await relocateSharedFilesBeforePlaylistRemoval(playlistType, {
          downloadRoot: this.downloadRoot,
        });
        await fs.rm(flowDir, { recursive: true, force: true });
        console.log(`[PlaylistManager] Cleaned unused files for ${playlistType}`);
      } catch (error) {
        console.warn(
          `[PlaylistManager] Failed to delete files for ${playlistType}:`,
          asAppError(error)?.message,
        );
      }
      downloadTracker.clearByPlaylistId(playlistType);
      const { repairJobsUnderRemovedPlaylistDir } = await import("../downloadJobs/fileReuse.ts");
      await repairJobsUnderRemovedPlaylistDir(playlistType, { downloadRoot: this.downloadRoot });
    }
  }

  getPlaylistName(playlistType: string) {
    const entities = this._playlistEntities();
    if (!entities.some((entity) => entity.id === playlistType)) return playlistType;
    return playlistDisplayNames(entities).get(playlistType) ?? playlistType;
  }

  getArtworkContextForPlaylistId(playlistId: string) {
    const flow = flowPlaylistConfig.getFlow(playlistId);
    if (flow) return { kind: "Flow", title: flow.name };
    const playlist = flowPlaylistConfig.getStaticPlaylist(playlistId);
    if (playlist) return { kind: "Playlist", title: playlist.name };
    return null;
  }

  _resolveArtworkBase(playlistId: string) {
    const playlistName = this.getPlaylistName(playlistId);
    if (!playlistName) return null;
    const baseName = this._getPlaylistBaseName(playlistName);
    const safeRoot = path.resolve(this.libraryRoot);
    return { safeRoot, baseName, playlistName };
  }

  _artworkSuppressPath(safeRoot: string, baseName: string) {
    const safePath = path.resolve(safeRoot, `${baseName}${ARTWORK_SUPPRESS_SUFFIX}`);
    if (path.dirname(safePath) !== safeRoot) return null;
    return safePath;
  }

  async _isArtworkGenerationSuppressed(safeRoot: string, baseName: string) {
    const suppressPath = this._artworkSuppressPath(safeRoot, baseName);
    if (!suppressPath) return false;
    try {
      const stat = await fs.stat(suppressPath);
      return stat.isFile();
    } catch {
      return false;
    }
  }

  async _setArtworkGenerationSuppressed(safeRoot: string, baseName: string, suppressed: boolean) {
    const suppressPath = this._artworkSuppressPath(safeRoot, baseName);
    if (!suppressPath) return;
    if (suppressed) {
      await fs.writeFile(suppressPath, "", "utf8");
      return;
    }
    try {
      await fs.unlink(suppressPath);
    } catch {}
  }

  async resolveArtworkFile(playlistId: string) {
    const resolved = this._resolveArtworkBase(playlistId);
    if (!resolved) return null;
    for (const extension of ARTWORK_FILE_EXTENSIONS) {
      const safePath = path.resolve(resolved.safeRoot, `${resolved.baseName}${extension}`);
      if (path.dirname(safePath) !== resolved.safeRoot) continue;
      try {
        const stat = await fs.stat(safePath);
        if (stat.isFile()) {
          return { ...resolved, safePath, extension };
        }
      } catch {}
    }
    return null;
  }

  async _saveArtworkBuffer(playlistId: string, buffer: Buffer) {
    const resolved = this._resolveArtworkBase(playlistId);
    if (!resolved) throw new Error("Playlist not found");
    await fs.mkdir(resolved.safeRoot, { recursive: true });
    const webpPath = path.join(resolved.safeRoot, `${resolved.baseName}.webp`);
    await writePlaylistArtworkWebpFromBuffer(buffer, webpPath);
    for (const extension of [".jpg", ".png"]) {
      await fs
        .unlink(path.join(resolved.safeRoot, `${resolved.baseName}${extension}`))
        .catch(() => {});
    }
    await this._setArtworkGenerationSuppressed(resolved.safeRoot, resolved.baseName, false);
    return webpPath;
  }

  async _readOriginalArtwork(playlistId: string, sourceUrl: string) {
    if (!sourceUrl.startsWith("/")) return readPlaylistImageBuffer(sourceUrl);
    const playlist = flowPlaylistConfig.getStaticPlaylist(playlistId);
    const source = playlist?.importSource;
    if (playlist?.ownerUserId && source?.provider === "aurral-discovery" && source.externalId) {
      const { getCatalogCover } = await import("../discovery/catalogPlaylists.ts");
      const cover = await getCatalogCover(playlist.ownerUserId, source.externalId);
      if (cover) return fs.readFile(await browseCoverFile(cover));
    }
    throw new Error("Playlist cover unavailable");
  }

  async _saveOriginalArtwork(playlistId: string, sourceUrl: string) {
    const buffer = await this._readOriginalArtwork(playlistId, sourceUrl);
    const outputPath = await this._saveArtworkBuffer(playlistId, buffer);
    this._rememberArtwork(playlistId, {
      mode: "original",
      sourceUrl,
      artistKey: null,
      color: null,
      fallbackSignature: null,
    });
    return outputPath;
  }

  async restoreOriginalArtwork(playlistId: string) {
    return withLock(`playlist-artwork:${playlistId}`, async () => {
      const sourceUrl = flowPlaylistConfig.getStaticPlaylist(playlistId)?.importSource?.artworkUrl;
      if (!sourceUrl)
        throw new Error("No original cover is available. Sync the playlist and try again.");
      const outputPath = await this._saveOriginalArtwork(playlistId, sourceUrl);
      return outputPath;
    });
  }

  async saveArtworkUpload(playlistId: string, buffer: Buffer) {
    return withLock(`playlist-artwork:${playlistId}`, async () => {
      const outputPath = await this._saveArtworkBuffer(playlistId, buffer);
      this._rememberArtwork(playlistId, {
        mode: "upload",
        sourceUrl: null,
        artistKey: null,
        color: null,
        fallbackSignature: null,
      });
      return outputPath;
    });
  }

  async removeArtwork(playlistId: string) {
    return withLock(`playlist-artwork:${playlistId}`, async () => {
      const resolved = this._resolveArtworkBase(playlistId);
      if (!resolved) {
        throw new Error("Playlist not found");
      }
      let removed = false;
      for (const extension of ARTWORK_FILE_EXTENSIONS) {
        const safePath = path.join(resolved.safeRoot, `${resolved.baseName}${extension}`);
        if (path.dirname(safePath) !== resolved.safeRoot) continue;
        try {
          await fs.unlink(safePath);
          removed = true;
        } catch {}
      }
      await this._setArtworkGenerationSuppressed(resolved.safeRoot, resolved.baseName, true);
      this._rememberArtwork(playlistId, {
        mode: "removed",
        sourceUrl: null,
        artistKey: null,
        color: null,
        fallbackSignature: null,
      });
      return removed;
    });
  }

  getArtworkPick(playlistId: string): PlaylistCoverPick | null {
    const state = getPlaylistArtworkState(playlistId);
    if (state?.mode !== "artist" && state?.mode !== "simple") return null;
    return this._artworkPick(playlistId, state.mode, state);
  }

  _artworkPick(
    playlistId: string,
    style: PlaylistArtworkStyle,
    state: Pick<PlaylistArtworkState, "artistKey" | "color">,
  ): PlaylistCoverPick {
    return {
      style,
      artistKey: state.artistKey,
      color: state.color ?? playlistCoverColorFor(playlistId),
    };
  }

  async shuffleArtwork(
    playlistId: string,
    style: PlaylistArtworkStyle,
    previous: PlaylistCoverPick | null,
  ) {
    if (!this.getArtworkContextForPlaylistId(playlistId)) throw new Error("Playlist not found");
    const { pick } = await shufflePlaylistCover({
      artists: this._artworkArtists(playlistId),
      style,
      previous: previous ?? getPlaylistArtworkState(playlistId),
    });
    return pick;
  }

  _artworkLayout(playlistId: string): PlaylistCoverLayout {
    const source = flowPlaylistConfig.getStaticPlaylist(playlistId)?.importSource;
    return source?.provider === "aurral-mix" && source.externalId
      ? playlistLayoutForMixId(source.externalId)
      : "cover";
  }

  async previewArtwork(playlistId: string, title: string, pick: PlaylistCoverPick) {
    if (!this.getArtworkContextForPlaylistId(playlistId)) throw new Error("Playlist not found");
    return renderPickedPlaylistCover({
      title,
      artists: this._artworkArtists(playlistId),
      pick,
      layout: this._artworkLayout(playlistId),
    });
  }

  async generateArtwork(
    playlistId: string,
    style: PlaylistArtworkStyle = "artist",
    pick: PlaylistCoverPick | null = null,
  ) {
    return withLock(`playlist-artwork:${playlistId}`, async () => {
      const resolved = this._resolveArtworkBase(playlistId);
      const context = this.getArtworkContextForPlaylistId(playlistId);
      if (!resolved || !context) throw new Error("Playlist not found");
      await fs.mkdir(resolved.safeRoot, { recursive: true });
      const flowRunAt = flowPlaylistConfig.getFlow(playlistId)?.lastRunAt ?? null;
      const generated = await writeGeneratedPlaylistArtwork({
        outputPath: path.join(resolved.safeRoot, `${resolved.baseName}.webp`),
        title: context.title,
        artists: this._artworkArtists(playlistId),
        style,
        layout: this._artworkLayout(playlistId),
        pick,
        previous: getPlaylistArtworkState(playlistId),
      });
      this._rememberArtwork(playlistId, { ...generated.state, flowRunAt });
      await this._setArtworkGenerationSuppressed(resolved.safeRoot, resolved.baseName, false);
      return generated.outputPath;
    });
  }
}

export const playlistManager = new PlaylistManager();
