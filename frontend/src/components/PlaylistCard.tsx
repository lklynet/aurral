import type { ReactNode } from "react";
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
      menu={{
        items: groupMenuItems(playback?.items ?? [], [
          sync,
          { id: "open", label: flow ? "Open flow" : "Open playlist", icon: ListMusic, ...link },
          ...items,
        ]),
      }}
    />
  );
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

export function LibraryPlaylistCard({
  playlist,
  artworkUrl,
  detail,
  playbackFor,
  playable,
}: {
  playlist: Pick<StaticPlaylist, "id" | "name"> &
    Partial<Pick<StaticPlaylist, "importSource" | "recordHistory">>;
  artworkUrl?: string | null;
  detail: ReactNode;
  playbackFor: CatalogPlayback;
  playable: boolean;
}) {
  const { id, name, recordHistory } = playlist;
  const plugins = usePlaylistPluginActions(id);
  const share = useShareMenuItem();
  const items = [share({ kind: "playlist", playlistId: id, title: name }, name), ...plugins];
  return (
    <PlaylistCard
      name={name}
      link={{ to: playlistPath(id) }}
      artworkUrl={artworkUrl}
      detail={detail}
      badge={playlist.importSource && <SyncedBadge importSource={playlist.importSource} />}
      playback={
        playable ? playbackFor({ kind: "library-playlist", id, name, recordHistory }) : null
      }
      items={items}
    />
  );
}

export function FlowPlaylistCard({
  flow,
  stats,
  artworkUrl,
  playbackFor,
  context,
}: {
  flow: Pick<Flow, "id" | "name"> & Partial<Pick<Flow, "recordHistory">>;
  stats?: PlaylistStatus["flowStats"][string];
  context?: { recipe: string; status: ReactNode };
  artworkUrl?: string | null;
  playbackFor: CatalogPlayback;
}) {
  const { id, name, recordHistory } = flow;
  const plugins = usePlaylistPluginActions(id);
  const counts = stats && flowPlaybackCounts(stats);
  const play = counts && (counts.full > 0 || counts.previews > 0);
  const summary = play && playlistPlaybackDetail(counts, true);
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
      flow
      row={Boolean(context)}
      name={name}
      link={{ to: flowPath(id) }}
      artworkUrl={artworkUrl}
      detail={detail}
      playback={
        play
          ? playbackFor({
              kind: "library-playlist",
              id,
              name,
              recordHistory,
              flow: true,
              previewOnly: !counts.full,
            })
          : null
      }
      items={plugins}
    />
  );
}
