import type { GuestImport } from "../../lib/guestCollection.ts";
import { db } from "../config/db-sqlite.ts";
import { saveCatalogFavorites } from "./catalogFavorites.ts";
import { playlistOperationQueue } from "./jobs/queues.ts";

export const importGuestCollection = db.transaction((userId: number, collection: GuestImport) => {
  saveCatalogFavorites(userId, collection.favorites);
  for (const { id, name, description, tracks } of collection.playlists) {
    const playlistId = `guest-${userId}-${id}`;
    playlistOperationQueue.enqueue(
      {
        kind: "static-playlist-create",
        label: "static-playlist:create",
        ownerUserId: userId,
        playlistId,
        name,
        description,
        tracks,
        downloadMissing: false,
      },
      { dedupeKey: playlistId },
    );
  }
});
