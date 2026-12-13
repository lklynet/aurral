import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { useHasPluginAlbumGroups } from "../../hooks/usePluginActions.ts";
import { queryKeys } from "../../queryClient.ts";
import { pluginsClient } from "../../utils/api/clients/plugins.ts";
import { getBrowserStorage } from "../../utils/browserCapabilities.ts";
import { formatDuration } from "../library/libraryShared.tsx";

const getAlbumGroups = pluginsClient["album-groups"][":albumId"].$get;
type AlbumGroup = InferResponseType<typeof getAlbumGroups, 200>["groups"][number];

const VIEW_KEY = "aurral.album-groups-view";
const ALBUM_GROUPS_STALE_MS = 5 * 60_000;
type AlbumGroupsView = "groups" | "tracks";

export function useAlbumGroups(
  album: { id: string | number } | null,
  entries: { libraryTrack: { id: string | number } | null }[],
) {
  const albumId = album?.id;
  const hasAlbumGroups = useHasPluginAlbumGroups();
  const { data } = useQuery({
    queryKey: queryKeys.pluginAlbumGroups(albumId),
    enabled: Boolean(albumId) && hasAlbumGroups,
    staleTime: ALBUM_GROUPS_STALE_MS,
    retry: false,
    queryFn: ({ signal }) =>
      parseResponse(getAlbumGroups({ param: { albumId: String(albumId) } }, { init: { signal } })),
  });
  const [view, setView] = useState<AlbumGroupsView>(() =>
    getBrowserStorage("local")?.getItem(VIEW_KEY) === "tracks" ? "tracks" : "groups",
  );
  const choose = (next: AlbumGroupsView) => {
    setView(next);
    getBrowserStorage("local")?.setItem(VIEW_KEY, next);
  };
  const rawGroups = data?.groups ?? [];
  const entryIds = new Set(
    entries.flatMap((entry) => (entry.libraryTrack ? [String(entry.libraryTrack.id)] : [])),
  );
  const hasMatches = rawGroups.some((group) =>
    group.tracks.some((track) => entryIds.has(String(track.trackId))),
  );
  const tab = hasMatches ? (data?.tab ?? null) : null;
  return {
    groups: tab && view === "groups" ? rawGroups : [],
    tabs: tab ? { tab, view, choose } : null,
  };
}

export function AlbumGroupTabs({ tabs }: { tabs: ReturnType<typeof useAlbumGroups>["tabs"] }) {
  if (!tabs) return null;
  return (
    <div className="artist-tabs" role="group" aria-label="Album view">
      {(
        [
          ["groups", tabs.tab],
          ["tracks", "By track"],
        ] as const
      ).map(([view, label]) => (
        <button
          key={view}
          type="button"
          className={`artist-tab${tabs.view === view ? " is-active" : ""}`}
          aria-pressed={tabs.view === view}
          onClick={() => tabs.choose(view)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function AlbumGroupHeading({ group, durationMs }: { group: AlbumGroup; durationMs: number }) {
  return (
    <div className="album-group">
      {group.label && <span className="album-group__detail">{group.label}</span>}
      <span className="album-group__line">
        <span className="album-group__title">{group.title}</span>
        {group.tracks.length > 1 && durationMs > 0 && (
          <span className="album-group__time">{formatDuration(durationMs)}</span>
        )}
      </span>
      {group.detail && <span className="album-group__detail">{group.detail}</span>}
    </div>
  );
}

// Tracks keep album order, so the queue plays what the list shows. A heading
// marks where a group starts, and "Other tracks" where ungrouped ones follow.
export function groupAlbumEntries<Entry extends { libraryTrack: { id: string | number } | null }>(
  entries: Entry[],
  sections: ReactNode[],
  groups: AlbumGroup[],
  durationOf: (entry: Entry) => number,
) {
  const placed = new Map(
    groups.flatMap((group) =>
      group.tracks.map((track) => [String(track.trackId), { group, ...track }]),
    ),
  );
  const placeOf = (entry: Entry | undefined) =>
    entry?.libraryTrack ? placed.get(String(entry.libraryTrack.id)) : undefined;
  const totals = new Map<AlbumGroup, number>();
  for (const entry of entries) {
    const group = placeOf(entry)?.group;
    if (group) totals.set(group, (totals.get(group) ?? 0) + durationOf(entry));
  }
  return entries.map((entry, index) => {
    const place = placeOf(entry);
    const group = place?.group;
    let section = group ? null : sections[index];
    if (group !== placeOf(entries[index - 1])?.group) {
      section = group ? (
        <AlbumGroupHeading group={group} durationMs={totals.get(group) ?? 0} />
      ) : (
        "Other tracks"
      );
    }
    return { entry, section, override: rowOverride(place) };
  });
}

function rowOverride(track: AlbumGroup["tracks"][number] | undefined) {
  return {
    ...(track?.title && { title: track.title }),
    ...(track?.number !== undefined && { number: track.number }),
    ...(track?.artist !== undefined && { subtitle: track.artist }),
  };
}
