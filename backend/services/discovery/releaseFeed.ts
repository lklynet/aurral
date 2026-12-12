import { FACTORY_MONITOR_RULES, releaseMatchesRules } from "../monitoring.ts";
import { withCoverUrls } from "../releaseGroupCoverService.ts";
import { getFreshReleasesByArtists } from "./freshReleases.ts";
import { getRecentReleases, toDay, type ReleaseWindow } from "./recentReleases.ts";
import { getUserDiscovery } from "./userDiscovery.ts";

type RecommendedRelease = ReturnType<typeof getFreshReleasesByArtists>[number];

const recommendedReleases = (userId: number | null) => {
  const ids = getUserDiscovery(userId, 0).body.recommendations.map(({ id }) => id);
  return ids.length
    ? getFreshReleasesByArtists(ids).filter((release) =>
        releaseMatchesRules(
          {
            type: release.albumType,
            typeKnown: release.typeKnown,
            secondaryTypes: release.secondaryTypes,
            releaseStatuses: release.releaseStatuses,
          },
          FACTORY_MONITOR_RULES,
        ),
      )
    : [];
};

const month = (releaseDate: string) => releaseDate.slice(0, 7);

async function releasesIn(
  when: ReleaseWindow,
  count: number,
  recommended: RecommendedRelease[],
  now: number,
  surface: "page" | "rail",
) {
  const fromLibrary = await getRecentReleases(count + 1, {
    when,
    now,
    includeOwned: surface === "page" && when === "released",
  });
  const libraryIds = new Set(fromLibrary.map((album) => album.releaseGroupMbid));
  const today = toDay(now);
  const fromRecommendations = recommended.filter(
    ({ releaseGroupMbid, releaseDate }) =>
      !libraryIds.has(releaseGroupMbid) &&
      (when === "upcoming" ? releaseDate > today : releaseDate <= today),
  );
  const direction = when === "upcoming" ? 1 : -1;
  const releases = [...fromLibrary, ...fromRecommendations];
  if (surface === "page") {
    return releases.sort((a, b) => direction * a.releaseDate.localeCompare(b.releaseDate));
  }
  return releases.sort(
    (left, right) =>
      direction * month(left.releaseDate).localeCompare(month(right.releaseDate)) ||
      Number(libraryIds.has(right.releaseGroupMbid)) -
        Number(libraryIds.has(left.releaseGroupMbid)) ||
      direction * left.releaseDate.localeCompare(right.releaseDate),
  );
}

export async function getReleaseFeed({
  userId,
  when,
  offset = 0,
  limit,
  now = Date.now(),
}: {
  userId: number | null;
  when: ReleaseWindow;
  offset?: number;
  limit: number;
  now?: number;
}) {
  const end = offset + limit;
  const releases = await releasesIn(when, end, recommendedReleases(userId), now, "page");
  return { releases: withCoverUrls(releases.slice(offset, end)), hasMore: releases.length > end };
}

export async function getReleaseRail({
  userId,
  limit,
  now = Date.now(),
}: {
  userId: number | null;
  limit: number;
  now?: number;
}) {
  const recommended = recommendedReleases(userId);
  const released = (await releasesIn("released", limit, recommended, now, "rail")).slice(0, limit);
  const upcoming =
    released.length < limit
      ? await releasesIn("upcoming", limit - released.length, recommended, now, "rail")
      : [];
  return withCoverUrls([...released, ...upcoming].slice(0, limit));
}
