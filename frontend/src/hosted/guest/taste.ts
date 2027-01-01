import { Hono } from "hono";
import type { InferRequestType } from "hono/client";
import { catalogIdentity, type CatalogFavorite } from "../../../../lib/catalogFavorite.ts";
import { DISCOVERY_FEEDBACK_LIMIT } from "../../../../lib/discoveryFeedback.ts";
import { genreKey } from "../../../../lib/genreKey.ts";
import { selectBestArtistImage } from "../../../../lib/imageRanking.ts";
import type { discoveryClient } from "../../utils/api/clients/discovery.ts";
import {
  previewArtistDiscoveryFeedback,
  revertDiscoveryFeedback,
  type DiscoveryFeedbackEntry,
} from "../../utils/discoveryFeedback.ts";
import { cachedAlbum, cachedArtist } from "./catalog.ts";
import { editGuest, readGuest } from "./storage.ts";

const key = (item: CatalogFavorite) => item.kind + ":" + catalogIdentity(item);
type FavoriteChange = InferRequestType<typeof discoveryClient.favorites.$put>["json"];

function artwork(item: CatalogFavorite & { image?: string }) {
  if (item.image) return item.image;
  if (item.kind === "artist")
    return selectBestArtistImage(cachedArtist(item.id)?.images ?? [])?.url;
  if (item.kind === "album") return cachedAlbum(item.id)?.cover;
  return item.kind === "playlist" ? item.artworkUrl : null;
}

function saveFeedback(change: (current: DiscoveryFeedbackEntry[]) => DiscoveryFeedbackEntry[]) {
  return editGuest((state) => {
    state.feedback = change(state.feedback).slice(0, DISCOVERY_FEEDBACK_LIMIT);
    return { success: true, feedbackList: state.feedback };
  });
}

function blockTag(tag: string, block: boolean) {
  return editGuest((state) => {
    state.blockedTags = state.blockedTags.filter((t) => genreKey(t) !== genreKey(tag));
    if (block) state.blockedTags.unshift(tag);
    return { tags: state.blockedTags };
  });
}

export const taste = new Hono()
  .get("/discover/favorites", (c) => {
    const favorites = readGuest().favorites.map(({ item }) => item);
    return c.json({ favorites, keys: favorites.map(key) });
  })
  .put("/discover/favorites", async (c) => {
    const { item, starred, starredAt } = await c.req.json<FavoriteChange>();
    const image = starred ? artwork(item) : null;
    const previous = editGuest((state) => {
      const existing = state.favorites.find((f) => key(f.item) === key(item));
      if (starred && !existing)
        state.favorites.unshift({
          item,
          starredAt: starredAt ?? Date.now(),
          image: image?.startsWith("https://") ? image : null,
        });
      if (!starred) state.favorites = state.favorites.filter((f) => key(f.item) !== key(item));
      return existing?.starredAt;
    });
    return c.json({ success: true, starredAt: previous });
  })
  .get("/library/favorites/page", (c) => {
    const { type = "all", direction, page = "1", pageSize = "100" } = c.req.query();
    const rows = readGuest()
      .favorites.filter(({ item }) => type === "all" || item.kind + "s" === type)
      .sort((a, b) => (b.starredAt - a.starredAt) * (direction === "desc" ? -1 : 1));
    const start = (Number(page) - 1) * Number(pageSize);
    const entries = rows.slice(start, start + Number(pageSize)).map(({ item, image }) => ({
      kind: "catalog",
      item: { ...item, image },
    }));
    return c.json({ entries, pages: [], total: rows.length, trackTotal: 0 });
  })
  .get("/discover/feedback", (c) => c.json({ feedback: readGuest().feedback }))
  .post("/discover/feedback", async (c) => {
    const payload = await c.req.json<DiscoveryFeedbackEntry>();
    const result = saveFeedback((current) => {
      const [entry, ...rest] = previewArtistDiscoveryFeedback(current, {
        artist: { id: payload.artistId, name: payload.artistName },
        payload,
        action: payload.action ?? "",
        isSelected: false,
      });
      return [{ ...entry, id: crypto.randomUUID() }, ...rest];
    });
    return c.json({ ...result, feedback: result.feedbackList[0] });
  })
  .delete("/discover/feedback/:id", (c) =>
    c.json(saveFeedback((current) => current.filter((entry) => entry.id !== c.req.param("id")))),
  )
  .post("/discover/feedback/restore", async (c) => {
    const { removeIds = [], entries = [] } = await c.req.json<{
      removeIds?: string[];
      entries?: DiscoveryFeedbackEntry[];
    }>();
    return c.json(
      saveFeedback((current) =>
        revertDiscoveryFeedback(current, {
          added: removeIds.map((id) => ({ id })),
          removed: entries,
        }),
      ),
    );
  })
  .get("/discover/blocked-tags", (c) => c.json({ tags: readGuest().blockedTags }))
  .post("/discover/blocked-tags", async (c) =>
    c.json(blockTag((await c.req.json<{ tag: string }>()).tag, true)),
  )
  .delete("/discover/blocked-tags", (c) => c.json(blockTag(c.req.query("tag") ?? "", false)));
