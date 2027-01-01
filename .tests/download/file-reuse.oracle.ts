import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { oracleProperty, pass, violation, type Observation } from "@tanstack/oracles";
import { db } from "../../backend/config/db-sqlite.ts";
import { dbOps } from "../../backend/db/helpers/index.ts";
import * as libraryStore from "../../backend/services/libraryMediaStore.ts";
import { downloadTracker } from "../../backend/services/downloadJobs/downloadTracker.ts";
import {
  relocateSharedFilesBeforePlaylistRemoval,
  removePlaylistFileIfUnshared,
  requeueJobsUsingRemovedFolders,
  resolveReusableTrackSource,
} from "../../backend/services/downloadJobs/fileReuse.ts";
import { AURRAL_FLOWS_DIR, isPathInsideRoot } from "../../backend/services/downloadPaths.ts";
import { logger } from "../../backend/services/logger.ts";
import { commitDownloadedFile } from "../../backend/services/downloadUtils.ts";

function differs(
  checkpoint: string,
  law: string,
  actual: unknown,
  expected: unknown,
): ReturnType<typeof violation> | null {
  if (JSON.stringify(actual) === JSON.stringify(expected)) return null;
  return violation(
    checkpoint,
    `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    law,
  );
}

function readError(observations: ReadonlyArray<Observation>): string | null {
  const entry = observations.find((o) => o.checkpoint === "error");
  return typeof entry?.value === "string" ? entry.value : null;
}

function readObs<T>(observations: ReadonlyArray<Observation>, checkpoint: string): T | undefined {
  return observations.find((o) => o.checkpoint === checkpoint)?.value as T | undefined;
}

async function withTempRoot<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-oracle-reuse-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function fileExistsOnDisk(filePath: string) {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

function addJobOrThrow(...args: Parameters<typeof downloadTracker.addJob>): string {
  const id = downloadTracker.addJob(...args);
  if (!id) throw new Error("Expected downloadTracker.addJob to return an id");
  return id;
}

function resetReuseState(flowIds: Array<string> = []) {
  downloadTracker.clearAll();
  dbOps.updateSettings({
    integrations: {},
    onboardingComplete: true,
    flows: flowIds.map((id) => ({ id, name: id, enabled: true })),
    staticPlaylists: [],
  });
}

type LocalResolveHistory = {
  ext: ".flac" | ".FLAC" | ".mp3" | ".MP3" | ".txt";
  numbered: boolean;
  targetPlaylistType: "library" | "flow-a";
  hasOtherFlowJob: boolean;
  otherJobSameAlbum: boolean;
  otherJobExcluded: boolean;
  otherJobSamePlaylist: boolean;
  anyAlbum: boolean;
};

const localResolveArb: fc.Arbitrary<LocalResolveHistory> = fc.record({
  ext: fc.constantFrom(".flac", ".FLAC", ".mp3", ".MP3", ".txt"),
  numbered: fc.boolean(),
  targetPlaylistType: fc.constantFrom("library", "flow-a"),
  hasOtherFlowJob: fc.boolean(),
  otherJobSameAlbum: fc.boolean(),
  otherJobExcluded: fc.boolean(),
  otherJobSamePlaylist: fc.boolean(),
  anyAlbum: fc.boolean(),
});

function modelResolve(h: LocalResolveHistory) {
  const localValid = h.ext !== ".txt";
  if (localValid) {
    return { found: true, kind: "local" as const, insideRoot: true };
  }
  if (!h.hasOtherFlowJob || h.otherJobExcluded || h.otherJobSamePlaylist) {
    return { found: false, kind: "none" as const, insideRoot: true };
  }
  const strictAlbum = h.targetPlaylistType === "library" || !h.anyAlbum;
  if (strictAlbum && !h.otherJobSameAlbum) {
    return { found: false, kind: "none" as const, insideRoot: true };
  }
  return { found: true, kind: "aurral-job" as const, insideRoot: true };
}

oracleProperty({
  id: "file-reuse-source-resolution",
  owns: ["backend/services/downloadJobs/fileReuse.ts#resolveReusableTrackSource"],
  law: {
    statement:
      "resolveReusableTrackSource matches local audio files regardless of extension case, enforces root containment on local lookup, skips excluded job IDs and same-playlist jobs on completed-job lookup, and keeps completed-job lookup album-strict for library targets.",
    authority:
      "backend/services/downloadJobs/fileReuse.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits: "Isolated local files and completed downloadTracker jobs under a temp downloadRoot.",
  },
  histories: {
    arbitrary: localResolveArb,
    runs: 60,
    fixedSeeds: [20261204],
    states: [
      "uppercase-ext-local",
      "unsupported-ext-skipped",
      "library-job-album-strict",
      "flow-cross-album-allowed",
      "excluded-job-skipped",
    ],
    constructed: [
      {
        name: "uppercase-flac-local-match",
        enters: ["uppercase-ext-local"],
        build: (): LocalResolveHistory => ({
          ext: ".FLAC",
          numbered: true,
          targetPlaylistType: "library",
          hasOtherFlowJob: false,
          otherJobSameAlbum: true,
          otherJobExcluded: false,
          otherJobSamePlaylist: false,
          anyAlbum: false,
        }),
      },
      {
        name: "library-stays-album-strict-even-with-any-album",
        enters: ["unsupported-ext-skipped", "library-job-album-strict"],
        build: (): LocalResolveHistory => ({
          ext: ".txt",
          numbered: false,
          targetPlaylistType: "library",
          hasOtherFlowJob: true,
          otherJobSameAlbum: false,
          otherJobExcluded: false,
          otherJobSamePlaylist: false,
          anyAlbum: true,
        }),
      },
      {
        name: "flow-cross-album-reuses-same-recording",
        enters: ["unsupported-ext-skipped", "flow-cross-album-allowed"],
        build: (): LocalResolveHistory => ({
          ext: ".txt",
          numbered: false,
          targetPlaylistType: "flow-a",
          hasOtherFlowJob: true,
          otherJobSameAlbum: false,
          otherJobExcluded: false,
          otherJobSamePlaylist: false,
          anyAlbum: true,
        }),
      },
      {
        name: "excluded-job-never-returned",
        enters: ["unsupported-ext-skipped", "excluded-job-skipped"],
        build: (): LocalResolveHistory => ({
          ext: ".txt",
          numbered: false,
          targetPlaylistType: "flow-a",
          hasOtherFlowJob: true,
          otherJobSameAlbum: true,
          otherJobExcluded: true,
          otherJobSamePlaylist: false,
          anyAlbum: true,
        }),
      },
    ],
  },
  model: modelResolve,
  reached: (h) => {
    const states: Array<string> = [];
    if (h.ext === ".FLAC" || h.ext === ".MP3") states.push("uppercase-ext-local");
    if (h.ext === ".txt") states.push("unsupported-ext-skipped");
    if (
      h.ext === ".txt" &&
      h.hasOtherFlowJob &&
      !h.otherJobExcluded &&
      !h.otherJobSamePlaylist &&
      h.targetPlaylistType === "library" &&
      !h.otherJobSameAlbum &&
      h.anyAlbum
    ) {
      states.push("library-job-album-strict");
    }
    if (
      h.ext === ".txt" &&
      h.hasOtherFlowJob &&
      !h.otherJobExcluded &&
      !h.otherJobSamePlaylist &&
      h.targetPlaylistType === "flow-a" &&
      !h.otherJobSameAlbum &&
      h.anyAlbum
    ) {
      states.push("flow-cross-album-allowed");
    }
    if (h.ext === ".txt" && h.hasOtherFlowJob && h.otherJobExcluded) {
      states.push("excluded-job-skipped");
    }
    return states;
  },
  driver: async (h, observe) => {
    try {
      await withTempRoot(async (downloadRoot) => {
        resetReuseState(["flow-a", "flow-b"]);
        const localDir =
          h.targetPlaylistType === "flow-a"
            ? path.join(downloadRoot, AURRAL_FLOWS_DIR, "flow-a", "Band", "Album B")
            : path.join(downloadRoot, "Band", "Album B");
        await fs.mkdir(localDir, { recursive: true });
        const localFile = path.join(localDir, `${h.numbered ? "01 - " : ""}Song${h.ext}`);
        await fs.writeFile(localFile, "audio-bytes");

        const excludeJobIds: Array<string> = [];
        let otherJobPath = "";
        if (h.hasOtherFlowJob) {
          const ownerPlaylist = h.otherJobSamePlaylist ? h.targetPlaylistType : "flow-b";
          const otherAlbum = h.otherJobSameAlbum ? "Album B" : "Album A";
          const otherAlbumMbid = h.otherJobSameAlbum ? "alb-b" : "alb-a";
          otherJobPath = path.join(
            downloadRoot,
            AURRAL_FLOWS_DIR,
            ownerPlaylist,
            "Band",
            otherAlbum,
            "OtherCopy.flac",
          );
          await fs.mkdir(path.dirname(otherJobPath), { recursive: true });
          await fs.writeFile(otherJobPath, "audio-bytes");
          const jobId = addJobOrThrow(
            {
              artistName: "Band",
              trackName: "Song",
              albumName: otherAlbum,
              trackMbid: "rec-1",
              albumMbid: otherAlbumMbid,
            },
            ownerPlaylist,
            { saved: true },
          );
          downloadTracker.setDone(jobId, otherJobPath, otherAlbum);
          if (h.otherJobExcluded) excludeJobIds.push(jobId);
        }

        const result = await resolveReusableTrackSource(
          {
            artistName: "Band",
            trackName: "Song",
            albumName: "Album B",
            trackMbid: "rec-1",
            albumMbid: "alb-b",
            ...(h.numbered && { trackNumber: 1 }),
          },
          {
            targetPlaylistType: h.targetPlaylistType,
            downloadRoot,
            anyAlbum: h.anyAlbum,
            excludeJobIds,
          },
        );
        const found = result.source !== null;
        const kind = !found
          ? "none"
          : result.source.sourcePath === path.resolve(localFile)
            ? "local"
            : "aurral-job";
        const insideRoot =
          !found || isPathInsideRoot(path.resolve(result.source.sourcePath), downloadRoot);
        observe("out", { found, kind, insideRoot });
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_h, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "L1");
    return differs("out", "L1", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "uppercase-ext-miss-caught",
      law: "L1",
      history: { constructed: "uppercase-flac-local-match" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out"
            ? { ...obs, value: { found: false, kind: "none", insideRoot: true } }
            : obs,
        ),
    },
  ],
});

type IndexedHistory = {
  request: "album" | "playlist" | "flow";
  sameAlbum: boolean;
  withAlbumId: boolean;
  readOnly: boolean;
  gap: number | null;
  enabled: boolean;
};

const indexedArb: fc.Arbitrary<IndexedHistory> = fc.record({
  request: fc.constantFrom("album", "playlist", "flow"),
  sameAlbum: fc.boolean(),
  withAlbumId: fc.boolean(),
  readOnly: fc.boolean(),
  gap: fc.constantFrom(0, 2_000, 10_000, 10_001, null),
  enabled: fc.boolean(),
});

function modelIndexed(h: IndexedHistory) {
  if (!h.sameAlbum) {
    if (h.request === "album") return null;
    if (h.request === "flow" && (!h.enabled || h.gap === null || h.gap > 10_000)) return null;
  }
  return {
    original: true,
    external: h.readOnly,
    album: "Original EP",
    metadata: h.sameAlbum ? null : "Original EP",
  };
}

async function indexRecording(root: string, readOnly: boolean) {
  const folder = path.join(root, readOnly ? "readonly" : "music");
  const file = path.join(folder, "Band", "Original EP", "01 - Song.flac");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "audio");
  dbOps.setJSONSetting("readOnlyFolders", readOnly ? [folder] : []);
  const artist = libraryStore.upsertLibraryArtist({ identityKey: "band", name: "Band" });
  const album = libraryStore.upsertLibraryAlbum({
    identityKey: "release-group:ep",
    releaseGroupMbid: "ep",
    title: "Original EP",
    artistId: artist.id,
  });
  const track = libraryStore.upsertLibraryTrack({
    identityKey: "recording:rec",
    mbid: "rec",
    title: "Song",
    artistName: "Band",
  });
  libraryStore.linkLibraryAlbumTrack({ albumId: album.id, trackId: track.id, trackNumber: 1 });
  libraryStore.upsertLibraryMediaFile({
    trackId: track.id,
    albumId: album.id,
    source: readOnly ? "readonly" : "aurral",
    path: file,
    durationMs: 200_000,
    quality: { format: "FLAC", bitrate: 900_000, sampleRate: 44100, bitsPerSample: 16 },
  });
  return file;
}

const indexedExample: IndexedHistory = {
  request: "album",
  sameAlbum: false,
  withAlbumId: true,
  readOnly: true,
  gap: 2_000,
  enabled: true,
};

oracleProperty({
  id: "file-reuse-indexed-recording",
  owns: ["backend/services/downloadJobs/fileReuse.ts#resolveReusableTrackSource"],
  law: {
    statement:
      "An indexed recording from a different album cannot fill an album request. Static playlists can borrow it, and Flows can borrow it within 10 seconds at enabled quality. Borrowed files keep their path, read-only status and album metadata.",
    authority:
      "Lee (lklynet), https://github.com/lklynet/aurral/issues/2870#issuecomment-7703961305, ADR 0003 and the existing Flow duration and quality constraints.",
    limits:
      "One indexed FLAC with a matching recording ID, no completed job or local filename match.",
  },
  histories: {
    arbitrary: indexedArb,
    runs: 40,
    fixedSeeds: [20261215],
    states: ["album", "same-album", "playlist", "flow", "too-long", "disabled"],
    constructed: [
      { name: "compilation", enters: ["album"], build: () => indexedExample },
      {
        name: "same-release",
        enters: ["same-album"],
        build: () => ({ ...indexedExample, sameAlbum: true }),
      },
      {
        name: "static",
        enters: ["playlist"],
        build: (): IndexedHistory => ({ ...indexedExample, request: "playlist" }),
      },
      {
        name: "boundary",
        enters: ["flow"],
        build: (): IndexedHistory => ({ ...indexedExample, request: "flow", gap: 10_000 }),
      },
      {
        name: "outside",
        enters: ["too-long"],
        build: (): IndexedHistory => ({ ...indexedExample, request: "flow", gap: 10_001 }),
      },
      {
        name: "disabled-tier",
        enters: ["disabled"],
        build: (): IndexedHistory => ({ ...indexedExample, request: "flow", enabled: false }),
      },
    ],
  },
  model: modelIndexed,
  reached: (h) => {
    if (h.sameAlbum) return ["same-album"];
    if (h.request !== "flow") return [h.request];
    if (h.gap === null || h.gap > 10_000) return ["too-long"];
    return [h.enabled ? "flow" : "disabled"];
  },
  driver: async (h, observe) => {
    await withTempRoot(async (root) => {
      resetReuseState(["flow-a"]);
      db.exec("SAVEPOINT indexed_reuse");
      try {
        dbOps.updateSettings({
          qualityProfile: { enabled: [h.enabled ? "flac-standard" : "mp3-320"] },
        });
        const file = await indexRecording(root, h.readOnly);
        const { source } = await resolveReusableTrackSource(
          {
            artistName: "Band",
            trackName: "Song",
            trackMbid: "rec",
            albumName: h.sameAlbum ? "Original EP" : "Best Of",
            albumMbid: h.withAlbumId ? (h.sameAlbum ? "ep" : "best") : null,
            durationMs: h.gap === null ? null : 200_000 + h.gap,
            requestGroupId: h.request === "album" ? "album-request" : null,
          },
          {
            targetPlaylistType: h.request === "flow" ? "flow-a" : "library",
            downloadRoot: path.join(root, "music"),
            anyAlbum: h.request === "playlist",
          },
        );
        observe(
          "source",
          source && {
            original: source.sourcePath === file,
            external: source.externalPath === file,
            album: source.albumName,
            metadata: source.albumMetadata?.albumName ?? null,
          },
        );
      } catch (error) {
        observe("error", String(error));
      } finally {
        db.exec("ROLLBACK TO indexed_reuse; RELEASE indexed_reuse");
      }
    });
  },
  check: (_h, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", err, "indexed");
    return differs("source", "indexed", readObs(observations, "source"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "borrowed-for-album",
      law: "indexed",
      history: { constructed: "compilation" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "source"
            ? {
                ...o,
                value: {
                  original: true,
                  external: true,
                  album: "Original EP",
                  metadata: "Original EP",
                },
              }
            : o,
        ),
    },
  ],
});

type RelocationHistory = {
  op: "relocate-folder" | "remove-file";
  hasFlowBSurvivor: boolean;
  hasLibrarySurvivor: boolean;
  libraryNewerThanFlow: boolean;
  hasExternal: boolean;
  hasSidecar: boolean;
};

const relocationArb: fc.Arbitrary<RelocationHistory> = fc.record({
  op: fc.constantFrom("relocate-folder", "remove-file"),
  hasFlowBSurvivor: fc.boolean(),
  hasLibrarySurvivor: fc.boolean(),
  libraryNewerThanFlow: fc.boolean(),
  hasExternal: fc.boolean(),
  hasSidecar: fc.boolean(),
});

function modelRelocation(h: RelocationHistory) {
  if (h.op === "remove-file") {
    if (h.hasExternal) {
      return {
        outcome: "skipped",
        audioExists: true,
        sidecarExists: h.hasSidecar,
        home: "flow-a",
        allSurvivorsFollow: true,
      };
    }
    if (h.hasLibrarySurvivor) {
      return {
        outcome: "relocated",
        audioExists: true,
        sidecarExists: h.hasSidecar,
        home: "library",
        allSurvivorsFollow: true,
      };
    }
    if (h.hasFlowBSurvivor) {
      return {
        outcome: "relocated",
        audioExists: true,
        sidecarExists: h.hasSidecar,
        home: "flow-b",
        allSurvivorsFollow: true,
      };
    }
    return {
      outcome: "deleted",
      audioExists: false,
      sidecarExists: false,
      home: "gone",
      allSurvivorsFollow: true,
    };
  }
  if (h.hasLibrarySurvivor) {
    return {
      outcome: "relocated",
      audioExists: true,
      sidecarExists: h.hasSidecar,
      home: "library",
      allSurvivorsFollow: true,
    };
  }
  if (h.hasFlowBSurvivor) {
    return {
      outcome: "relocated",
      audioExists: true,
      sidecarExists: h.hasSidecar,
      home: "flow-b",
      allSurvivorsFollow: true,
    };
  }
  return {
    outcome: "none",
    audioExists: true,
    sidecarExists: h.hasSidecar,
    home: "flow-a",
    allSurvivorsFollow: true,
  };
}

oracleProperty({
  id: "file-reuse-shared-relocation-and-cleanup",
  owns: [
    "backend/services/downloadJobs/fileReuse.ts#relocateSharedFilesBeforePlaylistRemoval",
    "backend/services/downloadJobs/fileReuse.ts#removePlaylistFileIfUnshared",
  ],
  law: {
    statement:
      "When relocating or removing a shared flow file, a permanent non-flow survivor takes precedence over an older ephemeral flow survivor so the file moves outside _flows and every surviving job follows it; unshared owned flow files are deleted with their sidecars, and external-path references are never deleted.",
    authority:
      "backend/services/downloadJobs/fileReuse.ts; docs/src/content/docs/admin/storage.mdx; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits: "Files inside _flows/<flowId> with active flows configured.",
  },
  histories: {
    arbitrary: relocationArb,
    runs: 48,
    fixedSeeds: [20261204],
    states: [
      "older-flow-newer-library-folder",
      "older-flow-newer-library-file",
      "unshared-deleted-with-sidecar",
      "external-preserved",
    ],
    constructed: [
      {
        name: "older-flow-newer-library-folder-relocation",
        enters: ["older-flow-newer-library-folder"],
        build: (): RelocationHistory => ({
          op: "relocate-folder",
          hasFlowBSurvivor: true,
          hasLibrarySurvivor: true,
          libraryNewerThanFlow: true,
          hasExternal: false,
          hasSidecar: false,
        }),
      },
      {
        name: "older-flow-newer-library-file-removal",
        enters: ["older-flow-newer-library-file"],
        build: (): RelocationHistory => ({
          op: "remove-file",
          hasFlowBSurvivor: true,
          hasLibrarySurvivor: true,
          libraryNewerThanFlow: true,
          hasExternal: false,
          hasSidecar: false,
        }),
      },
      {
        name: "unshared-flow-file-deleted-with-sidecar",
        enters: ["unshared-deleted-with-sidecar"],
        build: (): RelocationHistory => ({
          op: "remove-file",
          hasFlowBSurvivor: false,
          hasLibrarySurvivor: false,
          libraryNewerThanFlow: false,
          hasExternal: false,
          hasSidecar: true,
        }),
      },
      {
        name: "external-path-preserved",
        enters: ["external-preserved"],
        build: (): RelocationHistory => ({
          op: "remove-file",
          hasFlowBSurvivor: false,
          hasLibrarySurvivor: false,
          libraryNewerThanFlow: false,
          hasExternal: true,
          hasSidecar: true,
        }),
      },
    ],
  },
  model: modelRelocation,
  reached: (h) => {
    const states: Array<string> = [];
    if (
      h.op === "relocate-folder" &&
      h.hasFlowBSurvivor &&
      h.hasLibrarySurvivor &&
      h.libraryNewerThanFlow
    ) {
      states.push("older-flow-newer-library-folder");
    }
    if (
      h.op === "remove-file" &&
      !h.hasExternal &&
      h.hasFlowBSurvivor &&
      h.hasLibrarySurvivor &&
      h.libraryNewerThanFlow
    ) {
      states.push("older-flow-newer-library-file");
    }
    if (
      h.op === "remove-file" &&
      !h.hasExternal &&
      !h.hasFlowBSurvivor &&
      !h.hasLibrarySurvivor &&
      h.hasSidecar
    ) {
      states.push("unshared-deleted-with-sidecar");
    }
    if (h.op === "remove-file" && h.hasExternal) {
      states.push("external-preserved");
    }
    return states;
  },
  driver: async (h, observe) => {
    try {
      await withTempRoot(async (downloadRoot) => {
        resetReuseState(["flow-a", "flow-b"]);
        const sharedFile = path.join(
          downloadRoot,
          AURRAL_FLOWS_DIR,
          "flow-a",
          "Band",
          "Album",
          "Shared.flac",
        );
        const sidecarFile = sharedFile.replace(/\.flac$/, ".lrc");
        await fs.mkdir(path.dirname(sharedFile), { recursive: true });
        await fs.writeFile(sharedFile, "audio-bytes");
        if (h.hasSidecar) await fs.writeFile(sidecarFile, "[00:00.00] lyric");

        const ownerJobId = addJobOrThrow(
          { artistName: "Band", trackName: "Shared", albumName: "Album" },
          "flow-a",
          { saved: true },
        );
        downloadTracker.setDone(
          ownerJobId,
          sharedFile,
          "Album",
          h.hasExternal ? "/external/Shared.flac" : null,
        );
        db.prepare("UPDATE download_jobs SET created_at = ? WHERE id = ?").run(500, ownerJobId);

        const survivorIds: Array<string> = [];
        if (h.hasFlowBSurvivor) {
          const id = addJobOrThrow(
            { artistName: "Band", trackName: "Shared", albumName: "Album" },
            "flow-b",
            { saved: true },
          );
          downloadTracker.setDone(id, sharedFile, "Album");
          db.prepare("UPDATE download_jobs SET created_at = ? WHERE id = ?").run(
            h.libraryNewerThanFlow ? 1000 : 2000,
            id,
          );
          survivorIds.push(id);
        }
        if (h.hasLibrarySurvivor) {
          const id = addJobOrThrow(
            { artistName: "Band", trackName: "Shared", albumName: "Album" },
            "library",
            { saved: true },
          );
          downloadTracker.setDone(id, sharedFile, "Album");
          db.prepare("UPDATE download_jobs SET created_at = ? WHERE id = ?").run(
            h.libraryNewerThanFlow ? 2000 : 1000,
            id,
          );
          survivorIds.push(id);
        }

        let outcome: string;
        if (h.op === "relocate-folder") {
          const res = await relocateSharedFilesBeforePlaylistRemoval("flow-a", { downloadRoot });
          outcome = res.relocated > 0 ? "relocated" : "none";
        } else {
          const res = await removePlaylistFileIfUnshared(sharedFile, "flow-a", {
            downloadRoot,
            excludeJobIds: [ownerJobId],
          });
          outcome = res.action;
        }

        const survivorPaths = survivorIds.map((id) =>
          path.resolve(downloadTracker.getJob(id)?.finalPath ?? ""),
        );
        const currentAudioPath = survivorPaths[0] ?? path.resolve(sharedFile);
        const audioExists = await fileExistsOnDisk(currentAudioPath);
        // The sidecar must stay beside the audio after it moves.
        const sidecarExists = await fileExistsOnDisk(currentAudioPath.replace(/\.flac$/, ".lrc"));
        const allSurvivorsFollow = survivorPaths.every((p) => p === currentAudioPath);
        const flowsRoot = path.resolve(downloadRoot, AURRAL_FLOWS_DIR);
        const home = !audioExists
          ? "gone"
          : isPathInsideRoot(currentAudioPath, path.join(flowsRoot, "flow-a"))
            ? "flow-a"
            : isPathInsideRoot(currentAudioPath, path.join(flowsRoot, "flow-b"))
              ? "flow-b"
              : !isPathInsideRoot(currentAudioPath, flowsRoot)
                ? "library"
                : "other";

        observe("out", { outcome, audioExists, sidecarExists, home, allSurvivorsFollow });
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_h, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "L2");
    return differs("out", "L2", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "ephemeral-home-for-library-caught",
      law: "L2",
      history: { constructed: "older-flow-newer-library-folder-relocation" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out" && obs.value && typeof obs.value === "object"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), home: "flow-b" } }
            : obs,
        ),
    },
  ],
});

type RequeueHistory = {
  includeDownloadRootJob: boolean;
  includeRemovedJob: boolean;
  includeOverlappingKeptJob: boolean;
  includePrefixSiblingJob: boolean;
  includeUnrelatedKeptJob: boolean;
};

const requeueArb: fc.Arbitrary<RequeueHistory> = fc.record({
  includeDownloadRootJob: fc.boolean(),
  includeRemovedJob: fc.boolean(),
  includeOverlappingKeptJob: fc.boolean(),
  includePrefixSiblingJob: fc.boolean(),
  includeUnrelatedKeptJob: fc.boolean(),
});

oracleProperty({
  id: "file-reuse-removed-folder-requeue",
  owns: ["backend/services/downloadJobs/fileReuse.ts#requeueJobsUsingRemovedFolders"],
  law: {
    statement:
      "requeueJobsUsingRemovedFolders transitions to pending exactly those done jobs outside downloadRoot, outside all keptFolders, and inside a removedFolder (using real path containment rather than string prefixes), and returns that exact count.",
    authority:
      "backend/services/downloadJobs/fileReuse.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits:
      "Completed jobs across downloadRoot, removed, overlapping-kept, and prefix-sibling paths.",
  },
  histories: {
    arbitrary: requeueArb,
    runs: 32,
    fixedSeeds: [20261204],
    states: ["all-boundaries-exercised"],
    constructed: [
      {
        name: "overlapping-kept-and-prefix-sibling-protected",
        enters: ["all-boundaries-exercised"],
        build: (): RequeueHistory => ({
          includeDownloadRootJob: true,
          includeRemovedJob: true,
          includeOverlappingKeptJob: true,
          includePrefixSiblingJob: true,
          includeUnrelatedKeptJob: true,
        }),
      },
    ],
  },
  model: (h) => ({
    requeuedCount: h.includeRemovedJob ? 1 : 0,
    pendingLabels: h.includeRemovedJob ? ["removed"] : [],
  }),
  reached: (h) =>
    h.includeDownloadRootJob &&
    h.includeRemovedJob &&
    h.includeOverlappingKeptJob &&
    h.includePrefixSiblingJob
      ? ["all-boundaries-exercised"]
      : [],
  driver: async (h, observe) => {
    try {
      await withTempRoot(async (baseDir) => {
        resetReuseState([]);
        const downloadRoot = path.join(baseDir, "downloads");
        const removedFolder = path.join(baseDir, "ro-removed");
        const keptSubfolder = path.join(removedFolder, "kept");
        const prefixSibling = path.join(baseDir, "ro-removed-sibling");
        const unrelatedKept = path.join(baseDir, "ro-kept");

        const entries: Array<{ label: string; enabled: boolean; filePath: string }> = [
          {
            label: "download-root",
            enabled: h.includeDownloadRootJob,
            filePath: path.join(downloadRoot, "Band", "Album", "a.flac"),
          },
          {
            label: "removed",
            enabled: h.includeRemovedJob,
            filePath: path.join(removedFolder, "b.flac"),
          },
          {
            label: "overlapping-kept",
            enabled: h.includeOverlappingKeptJob,
            filePath: path.join(keptSubfolder, "c.flac"),
          },
          {
            label: "prefix-sibling",
            enabled: h.includePrefixSiblingJob,
            filePath: path.join(prefixSibling, "d.flac"),
          },
          {
            label: "unrelated-kept",
            enabled: h.includeUnrelatedKeptJob,
            filePath: path.join(unrelatedKept, "e.flac"),
          },
        ];

        const tracked: Array<{ label: string; jobId: string }> = [];
        for (const entry of entries) {
          if (!entry.enabled) continue;
          const jobId = addJobOrThrow(
            { artistName: "Band", trackName: entry.label, albumName: "Album" },
            "library",
            { saved: true },
          );
          downloadTracker.setDone(jobId, entry.filePath, "Album");
          tracked.push({ label: entry.label, jobId });
        }

        const requeuedCount = requeueJobsUsingRemovedFolders({
          downloadRoot,
          removedFolders: [removedFolder, downloadRoot],
          keptFolders: [keptSubfolder, unrelatedKept],
          reason: "Folder removed",
        });

        const pendingLabels = tracked
          .filter((item) => downloadTracker.getJob(item.jobId)?.status === "pending")
          .map((item) => item.label);

        observe("out", { requeuedCount, pendingLabels });
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_h, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "L3");
    return differs("out", "L3", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "prefix-sibling-requeue-caught",
      law: "L3",
      history: { constructed: "overlapping-kept-and-prefix-sibling-protected" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out"
            ? { ...obs, value: { requeuedCount: 2, pendingLabels: ["removed", "prefix-sibling"] } }
            : obs,
        ),
    },
  ],
});

// This property owns the promise that an import puts a download in its folder
// once, checked on the path `commitDownloadedFile` returns and on the files it
// leaves.
//
//   commitDownloadedFile(download, "Song.flac") // → "Song.flac" when the name is free
//   // → "Song (2).flac" when another file has the name
//   // → "Song.flac" when an earlier try of the same job put it there
//
// Two files with the same bytes look alike, so which one may an import keep? A
// job that stopped after it placed its song finds that song on the next try,
// and a second copy would be a duplicate. But the same bytes may also be an
// older Library file, a link to the download, or the download itself reached
// through a linked folder. Keeping one of those and then removing the download
// takes the only copy, or ties another owner's file to this job.
//
// What tells them apart is the occupant (what already has the name) and when it
// was placed, against when the job was queued. The model reads both from the
// history and never from production. The driver places the occupant first, then
// queues the job relative to the occupant's real change time, which nothing
// can set. It gives the errors that a file system without links, a second drive
// and a folder Aurral may not delete from would give, because a test machine
// may have none of them.
type Occupant = "none" | "link" | "copy" | "other" | "symlink" | "itself";
type Queued = "earlier" | "at-once" | "later" | "undated" | "upgrade" | "no-job";
type Disk = "one" | "no-links" | "links-denied" | "two" | "one-kept" | "two-kept" | "broken";

type ImportHistory = {
  occupant: Occupant;
  queued: Queued;
  disk: Disk;
  beside: boolean;
  preserve: boolean;
};

const importArb: fc.Arbitrary<ImportHistory> = fc.record({
  occupant: fc.constantFrom("none", "link", "copy", "other", "symlink", "itself"),
  queued: fc.constantFrom("earlier", "at-once", "later", "undated", "upgrade", "no-job"),
  // "kept" is a drive whose downloads Aurral may read but not delete.
  // "links-denied" is Android's app storage, which has no links either but
  // refuses them as if Aurral lacked permission.
  disk: fc.constantFrom("one", "no-links", "links-denied", "two", "one-kept", "two-kept", "broken"),
  // The download has another name in the folder it is imported to.
  beside: fc.boolean(),
  preserve: fc.boolean(),
});

function modelImport({ occupant, queued, disk, preserve }: ImportHistory) {
  const isEarlierTry =
    (occupant === "link" || occupant === "copy") && (queued === "earlier" || queued === "at-once");
  const isFree = occupant === "none" || isEarlierTry;
  const fails = disk === "broken" && !preserve && !isEarlierTry;
  const isUndeletable = disk.endsWith("kept") && !preserve;
  const downloadStays = preserve || isUndeletable || fails;
  const held = {
    none: null,
    link: "song",
    copy: "song",
    other: "other",
    symlink: "symlink",
    // The download is this file, so it goes when the download does.
    itself: downloadStays ? "song" : null,
  }[occupant];
  return {
    placed: fails ? null : isFree ? "Song.flac" : "Song (2).flac",
    error: fails ? "drive failed" : null,
    first: isFree && !fails ? "song" : held,
    second: isFree || fails ? null : "song",
    others: [],
    downloadStays,
    // A move costs no copy. A kept download gets one, because Aurral edits the
    // song's tags.
    moved: isEarlierTry ? occupant === "link" : !preserve && !fails && !disk.startsWith("two"),
    warned: isUndeletable ? [{ isDownload: true, reason: "EACCES" }] : [],
  };
}

const importExample: ImportHistory = {
  occupant: "copy",
  queued: "earlier",
  disk: "one",
  beside: false,
  preserve: false,
};
const importCase = (name: string, state: string, change: Partial<ImportHistory>) => ({
  name,
  enters: [state],
  build: (): ImportHistory => ({ ...importExample, ...change }),
});
const importCases = [
  importCase("free-name", "free", { occupant: "none" }),
  importCase("free-name-without-links", "no-links", { occupant: "none", disk: "no-links" }),
  importCase("free-name-with-links-denied", "links-denied", {
    occupant: "none",
    disk: "links-denied",
  }),
  importCase("free-name-on-another-drive", "two-drives", { occupant: "none", disk: "two" }),
  importCase("stopped-after-link", "resumed-link", { occupant: "link" }),
  importCase("stopped-after-link-beside", "resumed-link", { occupant: "link", beside: true }),
  importCase("stopped-after-copy", "resumed-copy", { disk: "two" }),
  importCase("stopped-with-kept-source", "resumed-preserve", { preserve: true }),
  importCase("placed-as-queued", "same-instant", { queued: "at-once" }),
  importCase("same-size-other-bytes", "other-bytes", { occupant: "other" }),
  importCase("other-bytes-without-links", "other-bytes", { occupant: "other", disk: "no-links" }),
  importCase("placed-before-queued", "older-file", { queued: "later" }),
  importCase("undated-job", "undated", { queued: "undated" }),
  importCase("upgrade", "upgrade", { queued: "upgrade" }),
  importCase("no-job", "no-job", { queued: "no-job" }),
  importCase("symlink-to-download", "symlink", { occupant: "symlink" }),
  importCase("linked-folder", "itself", { occupant: "itself" }),
  importCase("failing-drive", "broken", { occupant: "none", disk: "broken" }),
  importCase("undeletable-download", "kept-download", { occupant: "none", disk: "one-kept" }),
  importCase("undeletable-on-another-drive", "kept-download", { disk: "two-kept" }),
];

function importStates({ occupant, queued, disk, preserve }: ImportHistory) {
  const isTimely = queued === "earlier" || queued === "at-once";
  const isSong = occupant === "link" || occupant === "copy";
  const states = {
    free: occupant === "none",
    "no-links": disk === "no-links",
    "links-denied": disk === "links-denied",
    "two-drives": disk.startsWith("two"),
    "resumed-link": occupant === "link" && isTimely && !preserve,
    "resumed-copy": occupant === "copy" && isTimely && !preserve,
    "resumed-preserve": isSong && isTimely && preserve,
    "same-instant": isSong && queued === "at-once",
    "other-bytes": occupant === "other",
    "older-file": isSong && queued === "later",
    undated: isSong && queued === "undated",
    upgrade: isSong && queued === "upgrade",
    "no-job": isSong && queued === "no-job",
    symlink: occupant === "symlink" && isTimely,
    itself: occupant === "itself" && isTimely,
    broken: disk === "broken" && occupant === "none" && !preserve,
    "kept-download": disk.endsWith("kept"),
  };
  return Object.entries(states).flatMap(([name, entered]) => (entered ? [name] : []));
}

const SONG_BYTES = "song-bytes";
const isMissing = (file: string) =>
  fs.lstat(file).then(
    () => false,
    () => true,
  );
const diskError = (code: string) => Object.assign(new Error(code), { code });

// Fails like the drive in the history. As on Linux, a link to a taken name says
// so before the drive does.
async function onDisk<T>(disk: Disk, download: string, run: () => Promise<T>) {
  const { link, rm } = fs;
  fs.link = async (from, to) => {
    if (await isMissing(String(to))) {
      if (disk === "no-links") throw diskError("EPERM");
      if (disk === "links-denied") throw diskError("EACCES");
      // Something Aurral has no answer to, so not even an Error. A copy would get
      // past it, but Aurral copies only for another drive.
      if (disk === "broken" && from === download) throw "drive failed";
      if (disk.startsWith("two") && from === download) throw diskError("EXDEV");
    }
    return link(from, to);
  };
  fs.rm = async (file, options) => {
    if (disk.endsWith("kept") && file === download) throw diskError("EACCES");
    return rm(file, options);
  };
  try {
    return await run();
  } finally {
    Object.assign(fs, { link, rm });
  }
}

// What Aurral logs is how an admin learns that a download was left behind.
async function runImport(run: () => Promise<string>) {
  const { warn } = logger;
  const warnings: Array<{ sourcePath?: unknown; reason?: unknown }> = [];
  logger.warn = (_scope, _message, details) => {
    warnings.push({ ...details });
  };
  try {
    return { placed: await run(), error: null, warnings };
  } catch (error) {
    return { placed: null, error: String(error), warnings };
  } finally {
    logger.warn = warn;
  }
}

// Puts the download and the occupant on disk, and returns the download's path.
async function setUpImport(root: string, target: string, { occupant, beside }: ImportHistory) {
  const folder = path.dirname(target);
  await fs.mkdir(folder);
  if (occupant === "itself") {
    await fs.writeFile(target, SONG_BYTES);
    await fs.symlink(folder, path.join(root, "linked"));
    return path.join(root, "linked", path.basename(target));
  }
  const downloads = path.join(root, "downloads");
  await fs.mkdir(downloads);
  const download = beside
    ? path.join(folder, "download.flac")
    : path.join(downloads, path.basename(target));
  await fs.writeFile(download, SONG_BYTES);
  if (occupant === "link") await fs.link(download, target);
  if (occupant === "copy") await fs.copyFile(download, target);
  if (occupant === "other") await fs.writeFile(target, "else-bytes");
  if (occupant === "symlink") await fs.symlink(download, target);
  return download;
}

async function queueImportJob(target: string, queued: Queued) {
  if (queued === "no-job") return undefined;
  if (queued === "undated") return { createdAt: null };
  const placedAt = (await fs.lstat(target).catch(() => null))?.ctimeMs ?? Date.now();
  const gap = { earlier: -1000, "at-once": 0, later: 1000, upgrade: -1000 }[queued];
  return {
    createdAt: placedAt + gap,
    upgradeForJobId: queued === "upgrade" ? "original" : null,
  };
}

async function describeFile(file: string) {
  if (await isMissing(file)) return null;
  if ((await fs.lstat(file)).isSymbolicLink()) return "symlink";
  return (await fs.readFile(file, "utf8")) === SONG_BYTES ? "song" : "other";
}

oracleProperty({
  id: "import-places-a-download-once",
  owns: ["backend/services/downloadUtils.ts#commitDownloadedFile"],
  law: {
    statement:
      "For every import that succeeds, the song is at the path it returns, at most one file was added to the folder, and no other file there changed. An import keeps the file that already has the song's name only when that file is a regular file with the same bytes, was placed no earlier than the job was queued, isn't the download reached through another path, and the job isn't an upgrade. Otherwise it adds the song beside that file as \"(2)\". The download is then removed, unless the import must keep it. If Aurral may not delete it, the import still succeeds and logs which download stayed and why. When it places the song, it moves a download on the same drive without a copy, and copies one the import must keep. An import that fails leaves the download and the folder as they were.",
    authority:
      "Decision by Lee (GitHub lklynet), 2026-12-27, https://github.com/lklynet/aurral/pull/3260",
    limits:
      "One import at a time, with at most one file in its way. Tags are written later, so a song already tagged by the earlier try no longer has the same bytes. A file system without links, a second drive and an undeletable download are simulated by their errors.",
  },
  histories: {
    arbitrary: importArb,
    runs: 40,
    fixedSeeds: [20261227],
    states: [...new Set(importCases.flatMap(({ enters }) => enters))],
    constructed: importCases,
  },
  model: modelImport,
  reached: importStates,
  driver: async (h, observe) => {
    try {
      await withTempRoot(async (root) => {
        const target = path.join(root, "album", "Song.flac");
        const folder = path.dirname(target);
        const download = await setUpImport(root, target, h);
        const job = await queueImportJob(target, h.queued);
        const { ino } = await fs.stat(download);
        const { placed, error, warnings } = await runImport(() =>
          onDisk(h.disk, download, () =>
            commitDownloadedFile(download, target, {
              job,
              ...(h.preserve && { preserveSource: true }),
            }),
          ),
        );
        const second = path.join(folder, "Song (2).flac");
        const known = [target, second, download].map((file) => path.basename(file));
        observe("out", {
          placed: placed && path.relative(folder, placed),
          error,
          first: await describeFile(target),
          second: await describeFile(second),
          others: (await fs.readdir(folder)).filter((name) => !known.includes(name)),
          downloadStays: !(await isMissing(download)),
          moved: placed !== null && (await fs.stat(placed)).ino === ino,
          warned: warnings.map(({ sourcePath, reason }) => ({
            isDownload: sourcePath === download,
            reason,
          })),
        });
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_h, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "import");
    return differs("out", "import", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "second-copy-after-a-stop",
      law: "import",
      history: { constructed: "stopped-after-link" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out"
            ? {
                ...obs,
                value: { ...(obs.value as object), placed: "Song (2).flac", second: "song" },
              }
            : obs,
        ),
    },
    {
      name: "only-copy-lost",
      law: "import",
      history: { constructed: "symlink-to-download" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out"
            ? { ...obs, value: { ...(obs.value as object), placed: "Song.flac", second: null } }
            : obs,
        ),
    },
  ],
});
