import type { ReactNode } from "react";
import { CollectionHeader, CollectionPlayButtons } from "../../../components/CollectionHeader";
import {
  groupMenuItems,
  LibraryItemMenu,
  type LibraryMenuItem,
} from "../../../components/LibraryItemMenu";
import { Pause, SoundWave } from "../../../components/icons";
import { formatTrackTotal } from "../../../utils/trackAvailability";
import { PlaylistTrackCount, joinMeta } from "./PlaylistTrackCount";
import type { usePlaylistTrackPlayback } from "./playlistTrackComponents";

export function PlaylistHeader({
  cover,
  title,
  description,
  source,
  trackTotal,
  details = [],
  playback,
  children,
  items = [],
}: {
  cover: ReactNode;
  title: string;
  description?: string | null;
  source: ReactNode;
  trackTotal: number;
  details?: ReactNode[];
  playback: ReturnType<typeof usePlaylistTrackPlayback>;
  children?: ReactNode;
  items?: LibraryMenuItem[];
}) {
  const { counts, preview } = playback;
  const total = counts.full + counts.previews + counts.unavailable;
  const mixed = counts.full > 0 && counts.full < total;
  const menu = groupMenuItems(
    [
      preview && {
        id: "previews",
        icon: preview.playing ? Pause : SoundWave,
        label: preview.playing ? "Pause previews" : `Preview ${formatTrackTotal(preview.count)}`,
        onSelect: preview.toggle,
      },
      ...playback.queueMenuItems,
      playback.tasteItem,
    ],
    items,
  );
  return (
    <CollectionHeader
      cover={cover}
      title={title}
      subtitle={description}
      meta={
        <>
          {source && <span className="playlist-detail__source">{source}</span>}
          {joinMeta([
            total ? (
              <PlaylistTrackCount counts={counts} />
            ) : (
              Number.isFinite(trackTotal) && formatTrackTotal(trackTotal)
            ),
            ...details,
          ])}
        </>
      }
      actions={
        <>
          <CollectionPlayButtons
            label={title}
            previewOnly={playback.previewOnly}
            playCount={mixed ? counts.full + counts.previews : undefined}
            disabled={playback.disabled}
            isPlaying={playback.isListPlaying}
            isShuffleEnabled={playback.isShuffleEnabled}
            firstTrack={playback.firstTrack}
            onPlay={playback.handlePlayAll}
            onShuffle={playback.handleShufflePlay}
          />
          {children}
          <LibraryItemMenu label={title} contextMenu={false} items={menu} />
        </>
      }
    />
  );
}
