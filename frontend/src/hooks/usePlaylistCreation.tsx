import { lazy, Suspense, useState } from "react";
import { ListMusic, SlidersHorizontal } from "../components/icons";
import { useAuth } from "../contexts/AuthContext";

const CreatePlaylistModal = lazy(() => import("../components/CreatePlaylistModal"));
const SmartPlaylistEditor = lazy(() => import("../pages/playlists/smart/SmartPlaylistEditor"));

export function usePlaylistCreation(onCreated?: (id: string) => void) {
  const { hasFeature } = useAuth();
  const [editor, setEditor] = useState<"regular" | "smart" | null>(null);
  const close = () => setEditor(null);
  const regular = {
    id: "new",
    label: "New playlist",
    icon: ListMusic,
    closeBeforeSelect: true,
    onSelect: () => setEditor("regular"),
  };
  const smart = {
    id: "smart",
    label: "New smart playlist",
    icon: SlidersHorizontal,
    closeBeforeSelect: true,
    onSelect: () => setEditor("smart"),
  };
  const items = hasFeature("smartPlaylists") ? [regular, smart] : [regular];
  const dialog = editor && (
    <Suspense fallback={null}>
      {editor === "smart" ? (
        <SmartPlaylistEditor onClose={close} onSaved={(id) => onCreated?.(id)} />
      ) : (
        <CreatePlaylistModal onClose={close} onCreated={onCreated} />
      )}
    </Suspense>
  );
  return { items, openCreate: regular.onSelect, dialog };
}
