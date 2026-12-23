import { useState } from "react";
import { parseResponse } from "hono/client";
import * as v from "valibot";
import { guestImport } from "../../../../lib/guestCollection.ts";
import { ConfirmModal } from "../../components/ConfirmModal.tsx";
import { useAuth } from "../../contexts/AuthContext.tsx";
import { useToast } from "../../contexts/ToastContext.tsx";
import { queryClient, queryKeys } from "../../queryClient.ts";
import { discoveryClient } from "../../utils/api/clients/discovery.ts";
import {
  clearLibraryFavoritesCache,
  clearLibraryPageCache,
} from "../../utils/api/endpoints/library.ts";
import { activeServer, serverLabel, serverScoped } from "../../utils/server.ts";
import { readGuest } from "./storage.ts";

function collectionFor(key: string, canCopyPlaylists: boolean) {
  try {
    if (localStorage.getItem(key)) return null;
    const { favorites, playlists } = readGuest();
    const collection = v.parse(guestImport, {
      favorites: favorites.map((f) => f.item),
      playlists: canCopyPlaylists ? playlists : [],
    });
    if (!collection.favorites.length && !collection.playlists.length) return null;
    return collection;
  } catch {
    return null;
  }
}

function ImportPrompt({
  account,
  storageKey,
  canCopyPlaylists,
}: {
  account: string;
  storageKey: string;
  canCopyPlaylists: boolean;
}) {
  const [collection, setCollection] = useState(() => collectionFor(storageKey, canCopyPlaylists));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { showSuccess } = useToast();
  if (!collection) return null;
  const favorites = collection.favorites.length;
  const playlists = collection.playlists.length;
  const summary = [
    favorites && `${favorites} favorite${favorites === 1 ? "" : "s"}`,
    playlists && `${playlists} playlist${playlists === 1 ? "" : "s"}`,
  ]
    .filter(Boolean)
    .join(" and ");
  const dismiss = () => {
    setCollection(null);
    try {
      localStorage.setItem(storageKey, "1");
    } catch {}
  };
  async function copy() {
    if (!collection || busy) return;
    setBusy(true);
    setError(null);
    try {
      await parseResponse(discoveryClient["guest-collection"].$post({ json: collection }));
      clearLibraryFavoritesCache();
      clearLibraryPageCache();
      for (const queryKey of [
        queryKeys.libraryFavorites,
        queryKeys.catalogFavorites,
        queryKeys.libraryViewPrefix,
        queryKeys.playlistStatus,
      ])
        void queryClient.invalidateQueries({ queryKey });
      dismiss();
      showSuccess(
        playlists ? "Copy started. Playlists will appear as they’re ready." : "Favorites copied.",
      );
    } catch {
      setError("Couldn’t copy your music. Your saves are still in this browser.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <ConfirmModal
      open
      title="Keep your guest saves?"
      body={`Copy ${summary} from this browser to ${account}? Your local saves will stay here. No music will be downloaded.`}
      confirmLabel="Copy"
      cancelLabel="Keep here only"
      tone="primary"
      onCancel={dismiss}
      onConfirm={copy}
      busy={busy}
      busyLabel="Copying"
      error={error}
    />
  );
}

export default function GuestImport() {
  const { user, isAuthenticated, hasFeature, hasPermission } = useAuth();
  if (!activeServer || !isAuthenticated || !user?.id || !hasFeature("guestCollectionImport"))
    return null;
  const key = serverScoped(`guestImport:${user.id}`);
  return (
    <ImportPrompt
      key={key}
      storageKey={key}
      account={[user.username, serverLabel(activeServer)].filter(Boolean).join(" on ")}
      canCopyPlaylists={hasPermission("accessPlaylists")}
    />
  );
}
