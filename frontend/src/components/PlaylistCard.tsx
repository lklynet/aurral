import { GUEST } from "../utils/server.ts";
import { useTasteMenuItem } from "../hooks/useTasteMenuItem";
import { playlistTasteKey } from "../../../lib/tasteProfile.ts";
import { browsePlaylistSource, playlistSourceIdentity } from "../../../lib/browsePlaylists.ts";
import { useCatalogFavorite, type CatalogFavorite } from "../hooks/useCatalogFavorites";
import type { ComponentProps, ReactNode } from "react";
import { useShareMenuItem } from "../hooks/useShareAction";
import { usePlaylistPluginActions } from "../hooks/usePluginActions";
import type { CatalogPlayback } from "../hooks/useCatalogPlayback";
import { flowPath, playlistPath } from "../navigation/playlistPaths";
import type { Flow, PlaylistStatus, StaticPlaylist } from "../utils/playlistStats";
import { flowPlaybackCounts } from "../utils/trackAvailability";
import {
  getImportedProviderLabel,
  playlistPlaybackDetail,
  getImportedProviderLogo,
} from "../pages/playlists/playlistPageUtils";
import { ListMusic } from "./icons";
import type { FavoriteControl } from "./FavoriteButton";
import { groupMenuItems, type LibraryMenuItem } from "./LibraryItemMenu";
import { MusicCard, type MusicLink } from "./MusicCard";
import { ReleaseCoverImage } from "./ReleaseCoverImage";
import Tooltip from "./Tooltip";

export function PlaylistCard({
  name,
  link,
  artworkUrl,
  playback,
  detail,
  badge,
  favorite,
  sync,
  flow,
  items = [],
  row,
}: {
  name: string;
  link: NonNullable<MusicLink>;
  artworkUrl?: string | null;
  playback: ReturnType<CatalogPlayback>;
  detail: ReactNode;
  badge?: ReactNode;
  favorite?: FavoriteControl;
  sync?: LibraryMenuItem;
  flow?: boolean;
  items?: LibraryMenuItem[];
  row?: boolean;
}) {
  return (
    <MusicCard
      kind="playlist"
      row={row}
      name={name}
      link={link}
      artwork={
        <ReleaseCoverImage
          src={artworkUrl}
          alt=""
          loading="lazy"
          placeholder={
            <span className="artist-media-placeholder--discover">
              <ListMusic className="artist-icon-lg" aria-hidden="true" />
            </span>
          }
        />
      }
      detail={detail}
      badge={badge}
      playback={playback}
      favorite={favorite}
      menu={{ items: playlistMenuItems({ link, playback, sync, flow, items }) }}
    />
  );
}

export function playlistMenuItems({
  link,
  playback,
  sync,
  flow,
  items = [],
}: Pick<ComponentProps<typeof PlaylistCard>, "link" | "playback" | "sync" | "flow" | "items">) {
  return groupMenuItems(playback?.items ?? [], [
    sync,
    { id: "open", label: flow ? "Open flow" : "Open playlist", icon: ListMusic, ...link },
    ...items,
  ]);
}

type LibraryPlaylist = Pick<StaticPlaylist, "id" | "name"> &
  Partial<Pick<StaticPlaylist, "importSource" | "recordHistory" | "trackCount">>;

export function useFlowItems(id: string) {
  const tasteItem = useTasteMenuItem();
  const plugins = usePlaylistPluginActions(id);
  return groupMenuItems([tasteItem(playlistTasteKey({ type: "flow", id })), ...plugins]);
}

export function useLibraryPlaylistItems({ id, name, importSource }: LibraryPlaylist) {
  const tasteItem = useTasteMenuItem();
  const source = playlistSourceIdentity(browsePlaylistSource(importSource) ?? { id });
  const plugins = usePlaylistPluginActions(id);
  const share = useShareMenuItem();
  return groupMenuItems([
    tasteItem(playlistTasteKey(source)),
    !GUEST && share({ kind: "playlist", playlistId: id, title: name }, name),
    ...plugins,
  ]);
}

export function libraryPlaylistMenu({
  playlist,
  stats,
  playbackFor,
}: {
  playlist: LibraryPlaylist;
  stats?: PlaylistStatus["staticPlaylistStats"][string];
  playbackFor: CatalogPlayback;
}) {
  const { id, name, recordHistory, trackCount } = playlist;
  const source = browsePlaylistSource(playlist.importSource);
  const previewOnly = GUEST
    ? Boolean(trackCount)
    : Boolean(
        playlist.importSource &&
        stats &&
        !stats.done &&
        stats.pending + stats.downloading + stats.failed > 0,
      );
  return {
    name,
    link: { to: playlistPath(id) },
    playback:
      stats?.done || previewOnly
        ? playbackFor({
            kind: "library-playlist",
            id,
            name,
            recordHistory,
            previewOnly,
            catalog: source,
            imported: Boolean(playlist.importSource),
          })
        : null,
    favoriteItem: source ? ({ kind: "playlist", ...source, name, trackCount } as const) : null,
  };
}

export function flowMenu({
  flow,
  stats,
  playbackFor,
}: {
  flow: Pick<Flow, "id" | "name"> & Partial<Pick<Flow, "recordHistory">>;
  stats?: PlaylistStatus["flowStats"][string];
  playbackFor: CatalogPlayback;
}) {
  const { id, name, recordHistory } = flow;
  const counts = stats && flowPlaybackCounts(stats);
  const playable = counts && (counts.full > 0 || counts.previews > 0) ? counts : null;
  return {
    name,
    link: { to: flowPath(id) },
    counts: playable,
    playback: playable
      ? playbackFor({
          kind: "library-playlist",
          id,
          name,
          recordHistory,
          flow: true,
          previewOnly: !playable.full,
        })
      : null,
  };
}

function SyncedBadge({ importSource }: { importSource: StaticPlaylist["importSource"] }) {
  if (!importSource?.syncEnabled) return null;
  const logo = getImportedProviderLogo(importSource.provider);
  if (!logo) return null;
  const label = `Synced from ${getImportedProviderLabel(importSource.provider)}`;
  return (
    <Tooltip content={label}>
      <span className="playlists-page__synced" role="img" aria-label={label} tabIndex={0}>
        <img className="playlists-page__synced-logo" src={logo} alt="" aria-hidden="true" />
      </span>
    </Tooltip>
  );
}

function SyncedPlaylistCard({
  item,
  ...props
}: ComponentProps<typeof PlaylistCard> & { item: Extract<CatalogFavorite, { kind: "playlist" }> }) {
  const favorite = useCatalogFavorite(item);
  return <PlaylistCard {...props} favorite={favorite} />;
}

export function LibraryPlaylistCard({
  playlist,
  artworkUrl,
  detail,
  playbackFor,
  stats,
  row,
  move,
}: {
  playlist: LibraryPlaylist;
  artworkUrl?: string | null;
  detail: ReactNode;
  playbackFor: CatalogPlayback;
  stats?: PlaylistStatus["staticPlaylistStats"][string];
  row?: boolean;
  move?: LibraryMenuItem;
}) {
  const items = useLibraryPlaylistItems(playlist);
  const { favoriteItem, ...menu } = libraryPlaylistMenu({ playlist, stats, playbackFor });
  const props = {
    ...menu,
    artworkUrl,
    detail,
    row,
    badge: playlist.importSource && <SyncedBadge importSource={playlist.importSource} />,
    items: move ? [move, ...items] : items,
  };
  return favoriteItem ? (
    <SyncedPlaylistCard {...props} item={favoriteItem} />
  ) : (
    <PlaylistCard {...props} />
  );
}

export function FlowPlaylistCard({
  flow,
  stats,
  artworkUrl,
  playbackFor,
  context,
  row,
}: {
  row?: boolean;
  flow: Pick<Flow, "id" | "name"> & Partial<Pick<Flow, "recordHistory">>;
  stats?: PlaylistStatus["flowStats"][string];
  context?: { recipe: string; status: ReactNode };
  artworkUrl?: string | null;
  playbackFor: CatalogPlayback;
}) {
  const items = useFlowItems(flow.id);
  const { counts, ...menu } = flowMenu({ flow, stats, playbackFor });
  const summary = counts && playlistPlaybackDetail(counts, true);
  const detail = context ? (
    <span className="flows-list__detail">
      {summary && <span className="flows-list__summary">{summary}</span>}
      <span className="flows-list__recipe">{context.recipe}</span>
      <span className="flows-list__status">{context.status}</span>
    </span>
  ) : (
    <>Flow{summary && <> · {summary}</>}</>
  );
  return (
    <PlaylistCard
      {...menu}
      flow
      row={row || Boolean(context)}
      artworkUrl={artworkUrl}
      detail={detail}
      items={items}
    />
  );
}
