import { GUEST } from "../../../utils/server.ts";
import {
  Minus,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Share,
  Shuffle,
  SlidersHorizontal,
} from "../../../components/icons";
import { CatalogFavoriteButton } from "../../../components/CatalogFavoriteButton";
import { FavoriteButton } from "../../../components/TrackList";
import { CollectionPlayButtons } from "../../../components/CollectionHeader";
import { useArtistMonitoring } from "../../../components/ArtistMonitoringButtons";
import {
  groupMenuItems,
  LibraryItemMenu,
  type LibraryMenuItem,
} from "../../../components/LibraryItemMenu";
import { useShareAction } from "../../../hooks/useShareAction";
import { useMediaQuery } from "../../../hooks/useMediaQuery.ts";
import type { ArtistFeedbackAction } from "../../../utils/artistTaste.ts";
import { libraryArtistItems } from "../../library/LibraryCards";
import type { LocalArtist } from "../../library/useLibraryArtist";
import type { ArtistDetailsLibrary } from "../hooks/useArtistDetailsLibrary";
import type { usePreviewPlayer } from "../hooks/usePreviewPlayer";

type ArtistActions = {
  local?: LocalArtist;
  library: ArtistDetailsLibrary;
  mbid?: string;
  artistName: string;
  canChangeMonitoring: boolean;
  canAddArtist: boolean;
  showAdd: boolean;
  player: ReturnType<typeof usePreviewPlayer>;
  missingDownloads: { count: number; pending: boolean; onFind: () => void } | null;
  onEditIds: () => void;
  onTasteFeedback: (action: ArtistFeedbackAction) => void;
  tasteFeedbackUsed: Partial<Record<ArtistFeedbackAction, boolean>>;
  tasteActionPending: ArtistFeedbackAction | null;
};

function artistPlayControls({ local, player }: ArtistActions) {
  if (!local?.playback || player.hasPreviews) {
    return {
      previewOnly: player.previewOnly,
      disabled: !player.canPlayPreviews,
      isPlaying: player.isPlayAllActive,
      firstTrack: player.firstTrack,
      onPlay: player.handlePreviewPlayAll,
      onShuffle: player.previewOnly ? undefined : player.handlePreviewShuffle,
    };
  }
  const { playback } = local;
  return {
    isPlaying: playback.playing,
    loading: playback.loading,
    disabled: playback.loading,
    onPlay: playback.toggle,
    onShuffle: playback.shuffle,
  };
}

function managementItems(
  { mbid, showAdd, onEditIds }: ArtistActions,
  monitoring: ReturnType<typeof useArtistMonitoring>,
  items: LibraryMenuItem[],
) {
  return groupMenuItems(
    items,
    [!GUEST && !!mbid && { id: "edit-ids", label: "Edit IDs", icon: Pencil, onSelect: onEditIds }],
    showAdd ? [] : monitoring.monitoringItems,
    [
      !!mbid &&
        !!monitoring.reason && {
          id: "monitoring-blocked",
          label: monitoring.reason,
          disabled: true,
        },
    ],
  );
}

function useArtistMenu(props: ArtistActions, monitoring: ReturnType<typeof useArtistMonitoring>) {
  const {
    local,
    mbid,
    artistName,
    missingDownloads,
    tasteFeedbackUsed,
    tasteActionPending,
    onTasteFeedback,
  } = props;
  const share = useShareAction();
  const native = local
    ? libraryArtistItems(local.artist, local.actions, local.matchItems, {
        playable: local.trackCount > 0,
        detail: true,
      })
    : { queue: [], manage: [], extra: [], collection: null };
  const manage = managementItems(props, monitoring, native.manage);
  const collection: LibraryMenuItem[] = native.collection ?? [
    {
      id: "share",
      label: "Share",
      icon: Share,
      disabled: !artistName,
      onSelect: () => share({ kind: "artist", artistMbid: mbid, artistName }, artistName),
    },
  ];
  return groupMenuItems(
    native.queue,
    collection,
    [
      !!mbid && {
        id: "less_like_this",
        label: tasteFeedbackUsed.less_like_this ? "Recommend again" : "Don’t recommend",
        icon: Minus,
        checked: !!tasteFeedbackUsed.less_like_this,
        disabled: !!tasteActionPending,
        onSelect: () => onTasteFeedback("less_like_this"),
      },
      missingDownloads && {
        id: "find-missing",
        label: `Find ${missingDownloads.count} missing album${missingDownloads.count === 1 ? "" : "s"}`,
        icon: RefreshCw,
        disabled: missingDownloads.pending,
        onSelect: missingDownloads.onFind,
      },
      manage.length > 0 && {
        id: "manage",
        label: "Manage",
        icon: SlidersHorizontal,
        submenuItems: manage,
      },
    ],
    native.extra,
  );
}

export function ArtistDetailsActionBar(props: ArtistActions) {
  const { local, mbid, artistName, showAdd, canAddArtist, canChangeMonitoring, library } = props;
  const narrow = useMediaQuery("(max-width: 359px)");
  const monitoring = useArtistMonitoring({
    mbid,
    artistName,
    canChange: canChangeMonitoring,
    canAdd: canAddArtist,
    onChanged: library.reloadLibraryState,
  });
  const playback = artistPlayControls(props);
  const items = useArtistMenu(props, monitoring);
  if (narrow && playback.onShuffle) {
    items.unshift({
      id: "shuffle",
      label: "Shuffle",
      icon: Shuffle,
      disabled: playback.disabled,
      onSelect: playback.onShuffle,
    });
  }
  return (
    <div className="artist-actions" data-library-menu-target>
      <CollectionPlayButtons
        label={artistName}
        {...playback}
        onShuffle={narrow ? undefined : playback.onShuffle}
      />
      {local ? (
        <FavoriteButton label={artistName} {...local.actions.favoriteFor("artist", local.artist)} />
      ) : (
        mbid && <CatalogFavoriteButton item={{ kind: "artist", id: mbid, name: artistName }} />
      )}
      {showAdd && monitoring.monitoringItems.length ? (
        <LibraryItemMenu
          label={artistName}
          menuLabel="Artist downloads"
          triggerLabel="Follow artist"
          triggerClassName="btn btn-ghost btn-icon-square"
          triggerIcon={<Plus aria-hidden="true" />}
          contextMenu={false}
          align="start"
          disabled={monitoring.pending}
          items={monitoring.monitoringItems}
        />
      ) : null}
      {monitoring.dialog}
      <LibraryItemMenu
        label={artistName || "Artist"}
        menuLabel="Artist actions"
        triggerLabel="More artist actions"
        triggerClassName="btn btn-ghost btn-icon-square"
        triggerIcon={<MoreHorizontal aria-hidden="true" />}
        contextMenu={!!local}
        align="start"
        onMenuOpen={local?.actions.loadStaticPlaylists}
        items={items}
      />
    </div>
  );
}
