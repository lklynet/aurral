import { useState } from "react";
import { useAuth } from "../contexts/AuthContext";
import { useArtistMonitoring } from "./ArtistMonitoringButtons";
import { useShareMenuItem } from "../hooks/useShareAction";
import { Minus, User, SlidersHorizontal } from "./icons";
import { groupMenuItems, type LibraryMenuItem } from "./LibraryItemMenu";
import type { MusicLink } from "./MusicCard";

export function useArtistMenu({
  name,
  link,
  mbid,
  items,
  plugins,
  onMenuOpen,
  selected,
  onFeedback,
}: {
  name: string;
  link: MusicLink;
  mbid?: string;
  items?: LibraryMenuItem[];
  plugins?: LibraryMenuItem[];
  onMenuOpen?: () => unknown;
  selected?: boolean;
  onFeedback?: () => unknown;
}) {
  const { hasPermission } = useAuth();
  const share = useShareMenuItem();
  const [opened, setOpened] = useState(false);
  const canAdd = hasPermission("addArtist");
  const canChange = hasPermission("changeMonitoring");
  const monitoring = useArtistMonitoring({
    mbid: opened && (canAdd || canChange) ? mbid : null,
    artistName: name,
    canAdd,
    canChange,
  });
  return {
    dialog: monitoring.dialog,
    menu: {
      onMenuOpen: () => {
        setOpened(true);
        onMenuOpen?.();
      },
      items: groupMenuItems(
        items ?? [],
        [
          link && { id: "artist", label: "Open artist", icon: User, ...link },
          mbid ? share({ kind: "artist", artistMbid: mbid, artistName: name }, name) : null,
          onFeedback && {
            id: "less_like_this",
            icon: Minus,
            label: selected ? "Recommend again" : "Don’t recommend",
            selected,
            onSelect: onFeedback,
          },
        ],
        [
          monitoring.monitoringItems.length > 0 && {
            id: "manage",
            label: "Manage",
            icon: SlidersHorizontal,
            submenuItems: monitoring.monitoringItems,
          },
          ...(plugins ?? []),
        ],
      ),
    },
  };
}
