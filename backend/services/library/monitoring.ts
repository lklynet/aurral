import { asAppError } from "../../../lib/errors.ts";
import { db } from "../../config/db-sqlite.ts";
import type { LibraryArtistsRow } from "../../db/rows.ts";
import { hasPermission } from "../auth.ts";
import { loadFreshReleasesByArtist } from "../discovery/freshReleases.ts";
import { mapWithConcurrency } from "../discovery/helpers.ts";
import { enqueueSystemTask } from "../jobs/systemTasks.ts";
import { getLibraryManagementEntry, getManagementMap } from "../libraryManagementStore.ts";
import { upsertLibraryArtist } from "../libraryMediaStore.ts";
import { readRawLibraryMetadata } from "../libraryMetadata.ts";
import { getLibraryTrackOwnership } from "../libraryQueryService.ts";
import { logger } from "../logger.ts";
import {
  isStudioAlbum,
  listArtistReleases,
  monitoringToken,
  nextArtistMonitoring,
  nextMonitoringDefaults,
  normalizeMonitorRules,
  refreshArtistMissingReleases,
  resolveArtistMonitoring,
  selectMonitoredReleases,
  type MonitorRules,
} from "../monitoring.ts";
import {
  getMonitoringDefaults,
  getStoredArtistMonitoring,
  indexArtistExclusions,
  readArtistMonitoring,
  saveMonitoringDefaults,
  setArtistMonitoringState,
} from "../monitoringStore.ts";
import { getArtistTopTracks } from "../musicDataSource/index.ts";
import { getAlbumByMbid as getMetadataAlbumByMbid } from "../providers/metadataProvider.ts";
import { getNormalizedText, selectAlbumRelease } from "../providers/metadataRanking.ts";
import { isSilenceTrack } from "../trackMatching/titleText.ts";
import { addArtistCore, addMonitoredAlbum } from "./acquisition.ts";
import {
  albumWantsExpandedEdition,
  canAcquireMonitoredAlbum,
  libraryAlbumForReference,
  libraryArtistFallback,
  libraryTracksForAlbum,
  type LibraryArtistProjection,
} from "./read.ts";
import {
  artistMonitoringUpdates,
  isLibraryFailure,
  metadataLookups,
  recordingElsewhereStmt,
  resolveMonitoringRequest,
  serializeMonitoringUpdate,
  type ArtistAddOptions,
  type LibraryFailure,
  type LibraryUser,
  type MonitoringInput,
  type MonitoringRequest,
} from "./shared.ts";

type ArtistMonitoring = ReturnType<typeof resolveArtistMonitoring>;
type MonitoringDefaultsState = ReturnType<typeof getMonitoringDefaults>;
type MonitoringArtist = { id?: string | number | null; mbid: string | null; name: string };
type AurralRelease = Awaited<ReturnType<typeof listArtistReleases>>[number];
type ArtistExclusions = ReturnType<typeof indexArtistExclusions>;
type ReleaseSkipReason =
  | "complete"
  | "covered"
  | "excluded"
  | "metadata_unavailable"
  | "unmonitored";
type TrackSkipReason = "excluded" | "in_library" | "on_release" | "queued";

export type PlannedRelease = {
  id: string;
  title: string;
  type: string | null;
  secondaryTypes: string[];
  releaseDate: string | null;
  existing: boolean;
};

export type PlannedTopTrack = {
  title: string;
  albumName: string | null;
  mbid: string | null;
  durationMs: number | null;
};

export type MonitoringPlan = {
  releases: PlannedRelease[];
  topTracks: PlannedTopTrack[];
  skipped: { releaseGroupId: string; title: string; reason: ReleaseSkipReason }[];
  skippedTracks: { title: string; reason: TrackSkipReason }[];
  topTracksError: string | null;
};

const describeMonitoring = (effective: ArtistMonitoring, defaults: MonitoringDefaultsState) => ({
  monitored: Boolean(effective),
  useDefault: effective ? effective.useDefault : true,
  rules: effective?.rules ?? null,
  defaultRules: defaults.rules,
});

const summarizeMonitoringPlan = (plan: MonitoringPlan, queued: boolean) => ({
  queued,
  releaseGroupIds: plan.releases.map((release) => release.id),
  releases: plan.releases,
  topTracks: plan.topTracks,
  skipped: plan.skipped,
  skippedTracks: plan.skippedTracks,
  topTracksError: plan.topTracksError,
});

const defaultMonitoringArtists = () =>
  [...getManagementMap("artist").entries()].filter(
    ([, entry]) => entry.monitorRules?.default === true,
  );

const artistMetaRowStmt = db.prepare<
  [number],
  Pick<LibraryArtistsRow, "identity_key" | "mbid" | "name" | "metadata_json">
>("SELECT identity_key, mbid, name, metadata_json FROM library_artists WHERE id = ?");

function storeArtistMonitoring(
  artistId: number,
  stored: ReturnType<typeof nextArtistMonitoring> | null,
  defaults: MonitoringDefaultsState,
) {
  const artist = artistMetaRowStmt.get(artistId);
  if (!artist) return;
  const effective = resolveArtistMonitoring(stored, defaults);
  const startsMonitoring = Boolean(stored) && !getStoredArtistMonitoring(artistId);
  setArtistMonitoringState(artistId, stored, defaults);
  upsertLibraryArtist({
    identityKey: artist.identity_key,
    mbid: artist.mbid,
    name: artist.name,
    metadata: {
      ...readRawLibraryMetadata(artist.metadata_json),
      ...(startsMonitoring && { added: new Date().toISOString() }),
      monitored: Boolean(stored),
      monitorStartedAt: effective?.newSince ?? null,
    },
  });
}

async function fetchReleaseTracks(releaseGroupMbid: string, edition: MonitorRules["edition"]) {
  const album = await metadataLookups.add(() =>
    getMetadataAlbumByMbid(releaseGroupMbid, { withFallbackReleases: true }),
  );
  return (selectAlbumRelease(album, { edition })?.tracks ?? [])
    .map((track) => ({
      recording: String(track.recordingId || track.id || "").trim(),
      title: String(track.title || "").trim(),
    }))
    .filter((track) => Boolean(track.recording) && !isSilenceTrack(track.title));
}

function classifyReleaseCandidate(
  releaseId: string,
  rules: MonitorRules,
  exclusions: ArtistExclusions,
):
  | { kind: "skip"; reason: "excluded" | "unmonitored" | "complete" }
  | { kind: "include"; existing: boolean; complete: boolean } {
  if (exclusions.isAlbumExcluded(releaseId)) return { kind: "skip", reason: "excluded" };
  const existing = libraryAlbumForReference(releaseId);
  const override = existing ? getLibraryManagementEntry("album", Number(existing.id)) : null;
  if (override?.monitorMode === "unmonitored") return { kind: "skip", reason: "unmonitored" };
  if (existing && existing.statistics.percentOfTracks >= 100) {
    return rules.edition === "expanded" && !albumWantsExpandedEdition(releaseId)
      ? { kind: "include", existing: true, complete: true }
      : { kind: "skip", reason: "complete" };
  }
  return { kind: "include", existing: Boolean(existing), complete: false };
}

type TrackJobLookup = typeof import("../libraryTrackRequests.ts").findQueuedLibraryTrackJob;

function skipReasonForTopTrack(
  artistName: string,
  title: string,
  mbid: string | null,
  normalizedTitle: string,
  exclusions: ArtistExclusions,
  plannedTitles: Set<string>,
  findQueuedJob: TrackJobLookup,
): TrackSkipReason | null {
  if (exclusions.isTrackExcluded({ mbid, title })) return "excluded";
  const byTitle = { artistName, trackName: title };
  if (
    (mbid && getLibraryTrackOwnership({ ...byTitle, trackMbid: mbid })) ||
    getLibraryTrackOwnership(byTitle)
  ) {
    return "in_library";
  }
  if (plannedTitles.has(normalizedTitle)) return "on_release";
  if ((mbid && findQueuedJob({ ...byTitle, trackMbid: mbid })) || findQueuedJob(byTitle)) {
    return "queued";
  }
  return null;
}

async function planTopTracks(
  artist: MonitoringArtist,
  rules: MonitorRules,
  plan: MonitoringPlan,
  exclusions: ArtistExclusions,
  plannedTitles: Set<string>,
) {
  const entries = await getArtistTopTracks(
    { name: artist.name, mbid: artist.mbid },
    { limit: rules.topTracks },
  ).catch((error: unknown) => {
    logger.warn("library", "Aurral monitoring could not load top tracks", {
      artistMbid: artist.mbid,
      message: asAppError(error)?.message || String(error),
    });
    plan.topTracksError = "Top tracks are unavailable right now. Aurral tries again tomorrow.";
    return null;
  });
  if (!entries) return;
  const { findQueuedLibraryTrackJob } = await import("../libraryTrackRequests.ts");
  const seen = new Set<string>();
  for (const entry of entries.slice(0, rules.topTracks)) {
    const title = entry.name.trim();
    const key = getNormalizedText(title);
    if (!title || seen.has(key)) continue;
    seen.add(key);
    const mbid = entry.mbid?.trim() || null;
    const reason = skipReasonForTopTrack(
      artist.name,
      title,
      mbid,
      key,
      exclusions,
      plannedTitles,
      findQueuedLibraryTrackJob,
    );
    if (reason) {
      plan.skippedTracks.push({ title, reason });
    } else {
      plan.topTracks.push({
        title,
        albumName: entry.albumName?.trim() || null,
        mbid,
        durationMs: Number(entry.durationMs) || null,
      });
    }
  }
}

async function evaluateReleaseForPlan(
  release: AurralRelease,
  complete: boolean,
  needsTracklists: boolean,
  edition: MonitorRules["edition"],
  plannedRecordings: Set<string>,
  plannedTitles: Set<string>,
): Promise<ReleaseSkipReason | null> {
  const studioAlbum = isStudioAlbum(release);
  let tracks: { recording: string; title: string }[] = [];
  if (needsTracklists || complete) {
    try {
      tracks = await fetchReleaseTracks(release.id, edition);
    } catch {
      if (complete || !studioAlbum) return "metadata_unavailable";
    }
  }
  if (complete) {
    const linked = new Set(libraryTracksForAlbum(release.id).map((track) => track.mbid));
    if (tracks.every(({ recording }) => linked.has(recording))) return "complete";
  }
  const covered =
    !studioAlbum &&
    tracks.length > 0 &&
    tracks.every(
      ({ recording }) =>
        plannedRecordings.has(recording) ||
        Boolean(recordingElsewhereStmt.get(recording, release.id)),
    );
  if (covered) return "covered";
  for (const track of tracks) {
    plannedRecordings.add(track.recording);
    plannedTitles.add(getNormalizedText(track.title));
  }
  return null;
}

async function loadArtistReleasesForPlan(
  artistMbid: string,
  rules: MonitorRules,
): Promise<{ releases: AurralRelease[] } | LibraryFailure> {
  if (rules.catalog === "none" && !rules.newReleases) return { releases: [] };
  try {
    return { releases: await listArtistReleases(artistMbid, rules) };
  } catch (error) {
    logger.warn("library", "Aurral monitoring could not load artist releases", {
      artistMbid,
      message: asAppError(error)?.message || String(error),
    });
    return {
      error: "Artist releases are unavailable; monitoring was not changed",
      statusCode: 503,
      code: "metadata_unavailable",
    };
  }
}

// A release other than a studio album is skipped when every recording on it
// is already in the Library or on a release this plan downloads, such as a
// single that the album also has.
export async function planArtistMonitoring(
  artist: MonitoringArtist,
  effective: ArtistMonitoring,
): Promise<MonitoringPlan | LibraryFailure> {
  const plan: MonitoringPlan = {
    releases: [],
    topTracks: [],
    skipped: [],
    skippedTracks: [],
    topTracksError: null,
  };
  if (!effective || !artist.mbid) return plan;
  const { rules } = effective;
  const loaded = await loadArtistReleasesForPlan(artist.mbid, rules);
  if (isLibraryFailure(loaded)) return loaded;

  const exclusions = indexArtistExclusions(artist.mbid);
  const candidates: { release: AurralRelease; existing: boolean; complete: boolean }[] = [];
  for (const release of selectMonitoredReleases(loaded.releases, rules, effective)) {
    const verdict = classifyReleaseCandidate(release.id, rules, exclusions);
    if (verdict.kind === "skip") {
      plan.skipped.push({
        releaseGroupId: release.id,
        title: release.title,
        reason: verdict.reason,
      });
    } else {
      candidates.push({ release, existing: verdict.existing, complete: verdict.complete });
    }
  }

  const needsTracklists =
    rules.topTracks > 0 || candidates.some(({ release }) => !isStudioAlbum(release));
  const plannedRecordings = new Set<string>();
  const plannedTitles = new Set<string>();
  for (const { release, existing, complete } of candidates) {
    const skipReason = await evaluateReleaseForPlan(
      release,
      complete,
      needsTracklists,
      rules.edition,
      plannedRecordings,
      plannedTitles,
    );
    if (skipReason) {
      plan.skipped.push({ releaseGroupId: release.id, title: release.title, reason: skipReason });
      continue;
    }
    plan.releases.push({
      id: release.id,
      title: release.title,
      type: release.type || null,
      secondaryTypes: release.secondaryTypes,
      releaseDate: release.firstReleaseDate || null,
      existing,
    });
  }

  if (rules.topTracks > 0) await planTopTracks(artist, rules, plan, exclusions, plannedTitles);
  return plan;
}

function enqueueMonitoringApply(
  artist: MonitoringArtist,
  effective: ArtistMonitoring,
  plan: MonitoringPlan,
) {
  if (plan.releases.length === 0 && plan.topTracks.length === 0) return false;
  enqueueSystemTask({
    kind: "aurral-monitoring-apply",
    artistMbid: artist.mbid,
    token: monitoringToken(effective),
    releaseGroups: plan.releases.map(({ id, title }) => ({ id, title })),
    topTracks: plan.topTracks,
  });
  return true;
}

export function getArtistMonitoring(mbid: string) {
  const artist = libraryArtistFallback(mbid);
  const defaults = getMonitoringDefaults();
  const effective = artist?.managed ? readArtistMonitoring(Number(artist.id), defaults) : null;
  return { added: Boolean(artist), ...describeMonitoring(effective, defaults) };
}

type PlanFn = typeof planArtistMonitoring;

export async function applyArtistMonitoring(
  mbid: string,
  request: MonitoringRequest | null,
  planFn: PlanFn = planArtistMonitoring,
) {
  const artist = libraryArtistFallback(mbid);
  if (!artist) return { error: "Artist not found in the library", statusCode: 404 };
  return serializeMonitoringUpdate(artistMonitoringUpdates, Number(artist.id), async () => {
    const currentArtist = libraryArtistFallback(artist.id);
    if (!currentArtist) return { error: "Artist not found in the library", statusCode: 404 };
    const artistId = Number(currentArtist.id);
    const defaults = getMonitoringDefaults();
    const previous = currentArtist.managed ? readArtistMonitoring(artistId, defaults) : null;
    const stored = request ? nextArtistMonitoring(previous, request, defaults) : null;
    const effective = resolveArtistMonitoring(stored, defaults);
    const plan = await planFn(currentArtist, effective);
    if (isLibraryFailure(plan)) return plan;
    db.transaction(() => storeArtistMonitoring(artistId, stored, defaults)).immediate();
    const queued = enqueueMonitoringApply(currentArtist, effective, plan);
    return {
      ...(libraryArtistFallback(artistId) ?? currentArtist),
      ...describeMonitoring(effective, defaults),
      monitoring: summarizeMonitoringPlan(plan, queued),
    };
  });
}

export async function addArtist(
  mbid: string,
  artistName: string,
  options: ArtistAddOptions = {},
  applyMonitoring: typeof applyArtistMonitoring = applyArtistMonitoring,
) {
  if (
    options.monitoring?.monitored &&
    options.user &&
    !hasPermission(options.user, "changeMonitoring")
  ) {
    return { error: "Permission required: changeMonitoring", statusCode: 403, code: "forbidden" };
  }
  const artist = await addArtistCore(mbid, artistName, options);
  if (isLibraryFailure(artist) || options.albumOnly) return artist;
  const resolved = resolveMonitoringRequest(options.monitoring);
  if (isLibraryFailure(resolved)) return resolved;
  return resolved.request ? applyMonitoring(mbid, resolved.request) : artist;
}

async function ensureArtistForMonitoring(
  mbid: string,
  artistName: string | null | undefined,
  user: LibraryUser,
) {
  if (!hasPermission(user, "addArtist")) {
    return { error: "Permission required: addArtist", statusCode: 403, code: "forbidden" };
  }
  return addArtistCore(mbid, (artistName ?? "").trim(), { user });
}

export async function setArtistMonitoring(
  mbid: string,
  options: {
    monitoring?: MonitoringInput | null;
    artistName?: string | null;
    user?: LibraryUser;
  } = {},
  applyMonitoring: typeof applyArtistMonitoring = applyArtistMonitoring,
) {
  const artist = libraryArtistFallback(mbid);
  const resolved = resolveMonitoringRequest(options.monitoring);
  if (isLibraryFailure(resolved)) return resolved;
  if (!resolved.request && !artist?.managed) {
    return { ...(artist ?? { mbid }), monitored: false as const };
  }
  if (!artist) {
    const created = await ensureArtistForMonitoring(mbid, options.artistName, options.user ?? null);
    if (isLibraryFailure(created)) return created;
  }
  return applyMonitoring(mbid, resolved.request);
}

export async function previewArtistMonitoring(
  mbid: string,
  {
    monitoring,
    artistName = null,
  }: { monitoring?: MonitoringInput | null; artistName?: string | null } = {},
  planFn: PlanFn = planArtistMonitoring,
) {
  const resolved = resolveMonitoringRequest(monitoring);
  if (isLibraryFailure(resolved)) return resolved;
  const artist = libraryArtistFallback(mbid);
  const defaults = getMonitoringDefaults();
  const previous = artist?.managed ? readArtistMonitoring(Number(artist.id), defaults) : null;
  const stored = resolved.request
    ? nextArtistMonitoring(previous, resolved.request, defaults)
    : null;
  const effective = resolveArtistMonitoring(stored, defaults);
  const plan = await planFn(artist ?? { mbid, name: (artistName || "").trim() }, effective);
  if (isLibraryFailure(plan)) return plan;
  return {
    ...describeMonitoring(effective, defaults),
    monitoring: summarizeMonitoringPlan(plan, false),
  };
}

export function getMonitoringDefaultsState() {
  const defaults = getMonitoringDefaults();
  return {
    rules: defaults.rules,
    updatedAt: defaults.updatedAt || null,
    artistCount: defaultMonitoringArtists().length,
  };
}

export async function previewMonitoringDefaults(
  rules: unknown,
  planFn: PlanFn = planArtistMonitoring,
) {
  const normalized = normalizeMonitorRules(rules);
  if (isLibraryFailure(normalized)) return normalized;
  const currentDefaults = getMonitoringDefaults();
  const next = nextMonitoringDefaults(currentDefaults, normalized.rules);
  const artists = defaultMonitoringArtists();
  const preview = {
    rules: normalized.rules,
    artistCount: artists.length,
    releaseCount: 0,
    trackCount: 0,
    failedArtistCount: 0,
  };
  if (next.updatedAt === currentDefaults.updatedAt) return preview;
  await mapWithConcurrency(artists, 4, async ([artistId, entry]) => {
    const artist = libraryArtistFallback(artistId);
    if (!artist?.mbid) return;
    const plan = await planFn(artist, resolveArtistMonitoring(entry.monitorRules, next));
    if (isLibraryFailure(plan)) {
      preview.failedArtistCount += 1;
      return;
    }
    preview.releaseCount += plan.releases.filter((release) => !release.existing).length;
    preview.trackCount += plan.topTracks.length;
  });
  return preview;
}

export function setMonitoringDefaults(rules: unknown) {
  const normalized = normalizeMonitorRules(rules);
  if (isLibraryFailure(normalized)) return normalized;
  const previous = getMonitoringDefaults();
  const next = nextMonitoringDefaults(previous, normalized.rules);
  if (next !== previous) {
    db.transaction(() => {
      saveMonitoringDefaults(next);
      for (const [artistId, entry] of defaultMonitoringArtists()) {
        setArtistMonitoringState(artistId, entry.monitorRules, next);
      }
    }).immediate();
    enqueueSystemTask({ kind: "aurral-monitoring-reconcile" });
  }
  return getMonitoringDefaultsState();
}

async function acquireTopTracks(
  artist: LibraryArtistProjection,
  topTracks: PlannedTopTrack[],
  token: string | null,
) {
  const { requestLibraryTrack } = await import("../libraryTrackRequests.ts");
  const exclusions = indexArtistExclusions(artist.mbid);
  for (const track of topTracks) {
    if (monitoringToken(readArtistMonitoring(Number(artist.id))) !== token) return;
    if (exclusions.isTrackExcluded(track)) continue;
    try {
      await requestLibraryTrack(
        {
          artistName: artist.name,
          trackName: track.title,
          albumName: track.albumName || null,
          artistMbid: artist.mbid,
          trackMbid: track.mbid || null,
          durationMs: track.durationMs || undefined,
        },
        { automatic: true },
      );
    } catch (error) {
      logger.warn("library", "Aurral monitoring could not queue a top track", {
        artistMbid: artist.mbid,
        title: track.title,
        message: asAppError(error)?.message || String(error),
      });
    }
  }
}

async function acquireSingleRelease(
  artistMbid: string | undefined,
  release: Pick<PlannedRelease, "id" | "title">,
  expectedToken: string | null,
  edition: MonitorRules["edition"] | undefined,
) {
  if (!canAcquireMonitoredAlbum(artistMbid, release.id, expectedToken)) {
    return { releaseGroupId: release.id, status: "skipped" };
  }
  try {
    const album = await addMonitoredAlbum(
      artistMbid,
      release.id,
      release.title,
      { artistMbid, monitoringToken: expectedToken },
      { edition },
    );
    if (isLibraryFailure(album)) {
      logger.warn("library", "Aurral monitoring could not acquire an album", {
        artistMbid,
        releaseGroupId: release.id,
        message: album.error,
      });
      return { releaseGroupId: release.id, status: "failed" };
    }
    return {
      releaseGroupId: release.id,
      status: "albumStatus" in album ? album.albumStatus.status : album.status,
    };
  } catch (error) {
    logger.warn("library", "Aurral monitoring could not acquire an album", {
      artistMbid,
      releaseGroupId: release.id,
      message: asAppError(error)?.message || String(error),
    });
    return { releaseGroupId: release.id, status: "failed" };
  }
}

export async function acquireReleases({
  artistMbid,
  releaseGroups = [],
  topTracks = [],
  token = null,
}: {
  artistMbid?: string;
  releaseGroups?: Pick<PlannedRelease, "id" | "title">[];
  topTracks?: PlannedTopTrack[];
  token?: string | null;
} = {}) {
  const results = [];
  const artist = libraryArtistFallback(artistMbid);
  const effective = artist ? readArtistMonitoring(Number(artist.id)) : null;
  const expectedToken = token || monitoringToken(effective);
  for (const release of releaseGroups) {
    results.push(
      await acquireSingleRelease(artistMbid, release, expectedToken, effective?.rules.edition),
    );
  }
  if (artist && topTracks.length > 0) await acquireTopTracks(artist, topTracks, expectedToken);
  return results;
}

async function refreshAnnouncedReleases(
  mbid: string,
  effective: NonNullable<ArtistMonitoring>,
  announced: Awaited<ReturnType<typeof loadFreshReleasesByArtist>>,
) {
  const news = announced.get(mbid);
  if (!news || (effective.rules.catalog === "none" && !effective.rules.newReleases)) return;
  const exclusions = indexArtistExclusions(mbid);
  const eligible = selectMonitoredReleases(
    news.map((release) => ({
      ...release,
      id: release.releaseGroupMbid,
      firstReleaseDate: release.releaseDate,
    })),
    effective.rules,
    effective,
  ).filter(
    (release) =>
      classifyReleaseCandidate(release.id, effective.rules, exclusions).kind === "include",
  );
  if (eligible.length > 0) {
    await refreshArtistMissingReleases(
      mbid,
      eligible.map((release) => release.id),
    );
  }
}

export async function reconcileMonitoring(
  planFn: PlanFn = planArtistMonitoring,
  acquireFn: typeof acquireReleases = acquireReleases,
) {
  const defaults = getMonitoringDefaults();
  const monitoredArtists = [...getManagementMap("artist").entries()].filter(
    ([, entry]) => entry.monitorRules,
  );
  const artists = monitoredArtists.flatMap(([artistId, entry]) => {
    const artist = libraryArtistFallback(artistId);
    return artist?.mbid ? [{ artist, mbid: artist.mbid, entry }] : [];
  });
  const announced = await loadFreshReleasesByArtist(artists.map(({ mbid }) => mbid));
  let queuedAlbums = 0;
  let queuedTracks = 0;
  let failedArtists = 0;

  for (const { artist, mbid, entry } of artists) {
    const effective = resolveArtistMonitoring(entry.monitorRules, defaults);
    if (!effective) continue;
    await refreshAnnouncedReleases(mbid, effective, announced);
    const plan = await planFn(artist, effective);
    if (isLibraryFailure(plan)) {
      failedArtists += 1;
      continue;
    }
    const newReleases = plan.releases.filter((release) => !release.existing);
    if (newReleases.length === 0 && plan.topTracks.length === 0) continue;
    await acquireFn({
      artistMbid: mbid,
      releaseGroups: newReleases,
      topTracks: plan.topTracks,
      token: monitoringToken(effective),
    });
    queuedAlbums += newReleases.length;
    queuedTracks += plan.topTracks.length;
  }

  logger.info("library", "Aurral monitoring reconciliation finished", {
    artists: monitoredArtists.length,
    queuedAlbums,
    queuedTracks,
    failedArtists,
  });
  return { artists: monitoredArtists.length, queuedAlbums, queuedTracks, failedArtists };
}
