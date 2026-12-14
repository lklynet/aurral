import type { ComponentProps } from "react";
import { playbackAction, type PlaybackControl } from "./playbackAction";
import { favoriteActionLabel, type FavoriteControl } from "./FavoriteButton";
import { Heart } from "./icons";
import { groupMenuItems, LibraryItemMenu } from "./LibraryItemMenu";

export type MusicMenu = Omit<ComponentProps<typeof LibraryItemMenu>, "label">;

export type MusicMenuActions = {
  playback?: PlaybackControl | null;
  favorite?: FavoriteControl | null;
  onLongPress?: () => void;
};

function SavedHeart({ className }: { className?: string }) {
  return <Heart className={className} fill="currentColor" />;
}

export function favoriteMenuItem(favorite: FavoriteControl) {
  return {
    id: "favorite",
    icon: favorite.active ? SavedHeart : Heart,
    label: favoriteActionLabel(favorite.active),
    disabled: favorite.pending,
    onSelect: () => favorite.onToggle("menu"),
  };
}

function playbackMenuItem(playback: PlaybackControl) {
  const { Icon, label } = playbackAction(playback);
  return {
    id: "playback",
    icon: Icon,
    label,
    disabled: playback.loading,
    closeBeforeSelect: true,
    onSelect: playback.toggle,
  };
}

export function MusicItemMenu({
  playback,
  favorite,
  items = [],
  ...props
}: MusicMenu & MusicMenuActions & { label: string }) {
  const actions = groupMenuItems(
    [playback && playbackMenuItem(playback), favorite && favoriteMenuItem(favorite)],
    items,
  );
  return actions.length > 0 ? <LibraryItemMenu {...props} items={actions} /> : null;
}
