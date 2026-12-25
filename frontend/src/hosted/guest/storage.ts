import * as v from "valibot";
import { nearbyLocationSchema } from "../../../../lib/showLocation.ts";
import { guestCollection } from "../../../../lib/guestCollection.ts";
import { TRENDING_REGION_CHOICES } from "../../../../lib/trendingRegions.ts";

export const guestKey = "aurral.guest.v1";
const text = v.nullish(v.string());
const feedbackEntry = v.object({
  id: text,
  action: text,
  artistId: v.nullish(v.union([v.string(), v.number()])),
  artistName: text,
  sourceContext: text,
  tagContext: v.optional(v.array(v.string())),
  seedContext: v.optional(v.array(v.string())),
  createdAt: v.nullish(v.union([v.string(), v.number()])),
  expiresAt: v.nullish(v.union([v.string(), v.number()])),
});
const stateSchema = v.object({
  ...guestCollection.entries,
  order: v.array(v.string()),
  feedback: v.array(feedbackEntry),
  blockedTags: v.array(v.string()),
  location: v.nullish(nearbyLocationSchema),
  chartRegion: v.optional(v.picklist(TRENDING_REGION_CHOICES)),
});
type GuestState = v.InferOutput<typeof stateSchema>;

export class GuestStorageError extends Error {}

const emptyState = (): GuestState => ({
  favorites: [],
  playlists: [],
  order: [],
  feedback: [],
  blockedTags: [],
});

function load() {
  try {
    const raw = localStorage.getItem(guestKey);
    return raw === null ? emptyState() : v.parse(stateSchema, JSON.parse(raw));
  } catch {
    return null;
  }
}

export function readGuest(): GuestState {
  return load() ?? emptyState();
}

export function editGuest<T>(edit: (state: GuestState) => T) {
  const state = load();
  if (!state)
    throw new GuestStorageError(
      "Can’t access guest saves. Check that your browser allows site data.",
    );
  const result = edit(state);
  const snapshot = JSON.stringify(v.parse(stateSchema, state));
  try {
    localStorage.setItem(guestKey, snapshot);
  } catch {
    throw new GuestStorageError(
      "Can’t save changes. Check that this browser has space and allows site data.",
    );
  }
  return result;
}
