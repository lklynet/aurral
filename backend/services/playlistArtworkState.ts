import * as v from "valibot";
import { db } from "../config/db-sqlite.ts";
import { isPlaylistCoverColor } from "./playlistCoverTemplates.ts";
import { browseCoverSchema, type BrowseCover } from "./discovery/browseCoverSchema.ts";
import type { SettingsRow } from "../db/rows.ts";

export type PlaylistArtworkStyle = "artist" | "simple";
export type PlaylistArtworkState = {
  baseName?: string | null;
  awaitingFirstTrack?: boolean;
  browseCover?: BrowseCover;
  revision?: number;
  mode: PlaylistArtworkStyle | "original" | "upload" | "removed";
  title?: string | null;
  artistKey: string | null;
  color: number | null;
  sourceUrl: string | null;
};
const read = db.prepare<[string], Pick<SettingsRow, "value">>(
  "SELECT value FROM settings WHERE key = ?",
);
const write = db.prepare<[string, string]>(
  "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
);
const remove = db.prepare<[string]>("DELETE FROM settings WHERE key = ?");
const revisions = db.prepare<[], Pick<SettingsRow, "key"> & { revision: number | null }>(
  "SELECT key, CAST(json_extract(value, '$.revision') AS INTEGER) AS revision FROM settings WHERE key GLOB 'playlist-artwork:*' AND json_valid(value)",
);
const key = (playlistId: string) => `playlist-artwork:${playlistId}`;

const PLAYLIST_ARTWORK_MODES = ["artist", "simple", "original", "upload", "removed"] as const;

function parsePlaylistArtworkMode(value: unknown): PlaylistArtworkState["mode"] | null {
  return PLAYLIST_ARTWORK_MODES.find((entry) => entry === value) ?? null;
}

function readFiniteNumber(value: object, name: string) {
  const result: unknown = Reflect.get(value, name);
  return typeof result === "number" && Number.isFinite(result) ? result : null;
}

export function getPlaylistArtworkState(playlistId: string): PlaylistArtworkState | null {
  try {
    const value: unknown = JSON.parse(read.get(key(playlistId))?.value || "null");
    if (!value || typeof value !== "object") return null;
    const mode = parsePlaylistArtworkMode(Reflect.get(value, "mode"));
    if (!mode) return null;
    const field = (name: string) => {
      const result: unknown = Reflect.get(value, name);
      return typeof result === "string" ? result : null;
    };
    const browseCover: unknown = Reflect.get(value, "browseCover");
    const color: unknown = Reflect.get(value, "color");
    return {
      mode,
      revision: readFiniteNumber(value, "revision") ?? 0,
      baseName: field("baseName"),
      awaitingFirstTrack: Reflect.get(value, "awaitingFirstTrack") === true,
      title: field("title"),
      browseCover: v.is(browseCoverSchema, browseCover) ? browseCover : undefined,
      artistKey: field("artistKey"),
      color: isPlaylistCoverColor(color) ? color : null,
      sourceUrl: field("sourceUrl"),
    };
  } catch {
    return null;
  }
}

export function setPlaylistArtworkState(playlistId: string, state: PlaylistArtworkState) {
  const revision = Math.max(Date.now(), (getPlaylistArtworkState(playlistId)?.revision || 0) + 1);
  write.run(key(playlistId), JSON.stringify({ ...state, revision }));
}

export function deletePlaylistArtworkState(playlistId: string) {
  remove.run(key(playlistId));
}

export function getPlaylistArtworkRevisions() {
  return new Map(
    revisions
      .all()
      .flatMap(({ key, revision }) =>
        key && revision != null ? [[key.slice("playlist-artwork:".length), revision] as const] : [],
      ),
  );
}
