import type { NormalizedAlbum, NormalizedRelease } from "./metadataMappers.ts";
import {
  compareReleaseQuality,
  editionOrder,
  getNormalizedText,
  listsEveryTrack,
  selectAlbumRelease,
  tracksInOrder,
} from "./metadataRanking.ts";

const isOfficial = (release: NormalizedRelease) =>
  String(release.status || "").toLowerCase() === "official";

const isPseudoRelease = (release: NormalizedRelease) =>
  String(release.status || "").toLowerCase() === "pseudo-release";

function editionGroupKey(release: NormalizedRelease) {
  return isPseudoRelease(release) ? `pseudo:${release.id}` : editionOrder(release);
}

function earliestReleaseDate(releases: NormalizedRelease[]) {
  return releases.reduce<string | null>(
    (earliest, entry) =>
      entry.releaseDate && (!earliest || entry.releaseDate < earliest)
        ? entry.releaseDate
        : earliest,
    null,
  );
}

function pickEditionRelease(releases: NormalizedRelease[]) {
  return releases.reduce((best, entry) => {
    const quality = compareReleaseQuality(entry, best);
    if (quality !== 0) return quality < 0 ? entry : best;
    return (entry.releaseDate || "9999") < (best.releaseDate || "9999") ? entry : best;
  });
}

// An album's editions are the tracklists its releases list in full, the
// official and pseudo-release ones when it has any: official pressings with
// the same running order are one edition, while each pseudo-release stays
// selectable. The standard edition comes first, then the rest by date.
function layoutSignature(release: NormalizedRelease) {
  return tracksInOrder(release)
    .map(
      (track) =>
        `${track.mediumNumber || 1}:${
          track.trackPosition || track.trackNumber || 0
        }:${getNormalizedText(track.title)}`,
    )
    .join("\n");
}

export function albumEditions(
  group: NormalizedAlbum,
  currentLibraryRelease: NormalizedRelease | null = null,
) {
  const standard = selectAlbumRelease(group);
  const whole = group.releases.filter(listsEveryTrack);
  const selectable = whole.filter((release) => isOfficial(release) || isPseudoRelease(release));
  const pressings = Map.groupBy(selectable.length ? selectable : whole, editionGroupKey);
  const editions = [...pressings].map(([, releases]) => {
    const release =
      standard && releases.some((entry) => entry.id === standard.id)
        ? standard
        : pickEditionRelease(releases);
    const isStandard = release === standard;
    return {
      id: release.id,
      name: isStandard ? "Standard" : editionName(group, release, releases),
      date: earliestReleaseDate(releases) ?? release.releaseDate,
      trackCount: release.tracks.length,
      order: editionOrder(release),
      layout: layoutSignature(release),
      isStandard,
    };
  });
  if (
    currentLibraryRelease &&
    listsEveryTrack(currentLibraryRelease) &&
    !editionOf(editions, currentLibraryRelease)
  ) {
    editions.push({
      id: currentLibraryRelease.id,
      name: editionName(group, currentLibraryRelease),
      date: currentLibraryRelease.releaseDate,
      trackCount: currentLibraryRelease.tracks.length,
      order: editionOrder(currentLibraryRelease),
      layout: layoutSignature(currentLibraryRelease),
      isStandard: false,
    });
  }
  return editions.sort(
    (left, right) =>
      Number(right.isStandard) - Number(left.isStandard) ||
      (left.date || "9999").localeCompare(right.date || "9999") ||
      left.trackCount - right.trackCount,
  );
}

export function editionOf(
  editions: ReturnType<typeof albumEditions>,
  release: NormalizedRelease | null | undefined,
) {
  if (!release) return null;
  const exact = editions.find((edition) => edition.id === release.id);
  if (exact) return exact;
  const order = editionOrder(release);
  const layout = layoutSignature(release);
  return editions.find((edition) => edition.order === order && edition.layout === layout) || null;
}

function cleanEditionLabel(value: string) {
  const trimmed = value.replace(/^[\s.:/|–—([-]+|[\s)\]]+$/g, "").trim();
  return /[\p{L}\p{N}]/u.test(trimmed) ? trimmed : "";
}

function titleLabel(albumTitle: string, releaseTitle: string) {
  const title = releaseTitle.trim();
  const named = title.toLowerCase().startsWith(albumTitle.toLowerCase())
    ? title.slice(albumTitle.length)
    : title;
  return cleanEditionLabel(named);
}

const releaseTitleLabel = (group: NormalizedAlbum, release: NormalizedRelease) =>
  titleLabel(group.title, release.title) ||
  titleLabel(group.nativeTitle || group.title, release.nativeTitle || "");

function editionName(
  group: NormalizedAlbum,
  release: NormalizedRelease,
  pressings: NormalizedRelease[] = [release],
) {
  const name =
    releaseTitleLabel(group, release) ||
    pressings.map((entry) => releaseTitleLabel(group, entry)).find(Boolean) ||
    cleanEditionLabel(release.disambiguation) ||
    pressings.map((entry) => cleanEditionLabel(entry.disambiguation)).find(Boolean);
  const base = name ? name.charAt(0).toUpperCase() + name.slice(1) : "";
  if (isPseudoRelease(release)) {
    if (!base) return "Pseudo-Release";
    return /pseudo[-\s]?release/i.test(base) ? base : `${base} (Pseudo-Release)`;
  }
  return base || "Alternate edition";
}

type ReleaseLike = NormalizedRelease | null | undefined;
type LabelCredit = { id: string | null; name: string; catalogNumber: string | null };

function dedupeLabelCredits(entries: LabelCredit[]) {
  const byId = new Map<string, LabelCredit>();
  for (const entry of entries) {
    const key = entry.id ?? `name:${entry.name.toLowerCase()}`;
    if (!byId.has(key)) byId.set(key, entry);
  }
  return [...byId.values()];
}

export function extractReleaseLabels(release: ReleaseLike, albumLabels: LabelCredit[] = []) {
  if (!release) return dedupeLabelCredits(albumLabels);
  if (release.labels.length > 0) return dedupeLabelCredits(release.labels);
  if (release.label.length > 0) {
    const byName = new Map(albumLabels.map((entry) => [entry.name.toLowerCase(), entry]));
    return dedupeLabelCredits(
      release.label.map(
        (name) => byName.get(name.toLowerCase()) ?? { id: null, name, catalogNumber: null },
      ),
    );
  }
  return dedupeLabelCredits(albumLabels);
}

export function catalogEditions(group: NormalizedAlbum, current: NormalizedRelease | null = null) {
  const editions = albumEditions(group, current);
  const releaseById = new Map(group.releases.map((release) => [release.id, release]));
  const libraryId = editionOf(editions, current)?.id ?? null;
  return {
    editions: editions.map(({ id, name, date, trackCount }) => ({
      id,
      name,
      date,
      trackCount,
      labels: extractReleaseLabels(
        id === libraryId && current ? current : releaseById.get(id),
        group.labels,
      ),
    })),
    library: libraryId,
  };
}
