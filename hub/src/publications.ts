import type { D1Database } from "@cloudflare/workers-types/index.ts";
import * as v from "valibot";
import { MAX_SHARE_BYTES, parseShareManifest, withoutShareFiles } from "../../lib/shareManifest.ts";
import { artistProbeKeys } from "../../lib/artistMatch.ts";
import { creditKey, playlistStyleSchema } from "../../lib/publicPlaylist.ts";
import { allowedText, normalizeHandle } from "./handles.ts";

const SHELF_LIMIT = 60;
const RECENT_LIMIT = 36;

const MAX_REF_LENGTH = 128;

const submitted = v.object({
  manifest: v.unknown(),
  ref: v.optional(v.pipe(v.string(), v.maxLength(MAX_REF_LENGTH))),
  style: v.optional(playlistStyleSchema),
});

export function readPublication(raw: string) {
  if (new TextEncoder().encode(raw).length > MAX_SHARE_BYTES) return "too_large" as const;
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return "invalid" as const;
  }
  const result = v.safeParse(submitted, body);
  if (!result.success) return "invalid" as const;
  const { ref, style } = result.output;
  const manifest = parseShareManifest(result.output.manifest);
  if (manifest?.kind !== "playlist") return "invalid" as const;
  if (!allowedText(manifest.title)) return "title_not_allowed" as const;
  const playlist = withoutShareFiles(manifest);
  const artists = new Map<string, [string, string | null]>();
  for (const { artistName, artistMbid } of playlist.tracks)
    artists.set(artistMbid ?? artistName, [artistName, artistMbid]);
  return {
    ref,
    playlist,
    credits: JSON.stringify([...artists.values()]),
    style: style ? JSON.stringify(style) : null,
  };
}

type Publication = Extract<ReturnType<typeof readPublication>, object>;

export const linkedLinkId = (db: D1Database, tokenHash: string) =>
  db
    .prepare("SELECT id FROM links WHERE token_hash = ? AND account_id IS NOT NULL")
    .bind(tokenHash)
    .first<string>("id");

export const publish = (
  db: D1Database,
  linkId: string,
  { ref, playlist, credits, style }: Publication,
  now = Date.now(),
) => {
  if (!ref) return null;
  return db
    .prepare(
      `INSERT INTO publications (id, link_id, ref, title, track_count, manifest, credits, style, published_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (link_id, ref) DO UPDATE SET
         title = excluded.title, track_count = excluded.track_count,
         manifest = excluded.manifest, credits = excluded.credits, style = excluded.style, updated_at = excluded.updated_at
       RETURNING id, delisted`,
    )
    .bind(
      crypto.randomUUID(),
      linkId,
      ref,
      playlist.title,
      playlist.tracks.length,
      JSON.stringify(playlist),
      credits,
      style,
      now,
      now,
    )
    .first<{ id: string; delisted: number }>();
};

export async function updatePublication(
  db: D1Database,
  linkId: string,
  id: string,
  { playlist, credits, style }: Publication,
  now = Date.now(),
) {
  const result = await db
    .prepare(
      "UPDATE publications SET title = ?, track_count = ?, manifest = ?, credits = ?, style = ?, updated_at = ? WHERE id = ? AND link_id = ?",
    )
    .bind(
      playlist.title,
      playlist.tracks.length,
      JSON.stringify(playlist),
      credits,
      style,
      now,
      id,
      linkId,
    )
    .run();
  return result.meta.changes > 0;
}

export const unpublish = (db: D1Database, linkId: string, id: string) =>
  db
    .prepare("DELETE FROM publications WHERE id = ? AND link_id = ? AND delisted = 0")
    .bind(id, linkId)
    .run();

const creditsSchema = v.array(v.tuple([v.string(), v.nullable(v.string())]));

export async function shelf(db: D1Database, now = Date.now()) {
  const day = Math.floor(now / 86_400_000);
  const { results } = await db
    .prepare(
      `WITH ranked AS (
         SELECT p.id, p.rowid AS sequence, p.published_at, handles.handle,
           row_number() OVER (PARTITION BY links.account_id ORDER BY p.published_at DESC, p.rowid DESC) AS place,
           count(*) OVER (PARTITION BY links.account_id) AS by_creator
         FROM publications p
         JOIN links ON links.id = p.link_id
         JOIN handles ON handles.account_id = links.account_id
         WHERE p.delisted = 0
       ), rotation AS (
         SELECT max(1, CAST((count(*) - ?2 + ?3 - 1) / ?3 AS INTEGER)) AS days
         FROM ranked WHERE place <= 3
       ), candidates AS (
         SELECT ranked.*, row_number() OVER (ORDER BY published_at DESC, sequence DESC) AS position, count(*) OVER () AS total
         FROM ranked CROSS JOIN rotation
         WHERE place <= 2 OR place = 3 + ((?1 / rotation.days) % max(1, by_creator - 2))
       ), featured AS (
         SELECT * FROM candidates
         WHERE position <= ?2 OR (position - ?2 - 1 + ?1 * ?3) % max(1, total - ?2) < ?3
       )
       SELECT p.id, p.title, p.track_count AS trackCount, p.published_at AS publishedAt, f.handle, p.credits, p.style
       FROM featured f JOIN publications p ON p.id = f.id ORDER BY f.position`,
    )
    .bind(day, RECENT_LIMIT, SHELF_LIMIT - RECENT_LIMIT)
    .all<{
      id: string;
      title: string;
      trackCount: number;
      publishedAt: number;
      handle: string;
      credits: string;
      style: string | null;
    }>();
  return results.map(({ credits, style, ...item }) => {
    const names = new Set<string>();
    const keys = new Set<number>();
    const entries = v.parse(creditsSchema, JSON.parse(credits));
    for (const [name, id] of entries) {
      names.add(name);
      for (const credit of artistProbeKeys({ name, id })) keys.add(creditKey(credit));
    }
    const artists = [...names].slice(0, 5);
    return {
      ...item,
      artist: artists[0] ?? null,
      artists,
      artistCount: entries.length,
      artistKeys: [...keys],
      style: style ? v.parse(playlistStyleSchema, JSON.parse(style)) : undefined,
    };
  });
}

export async function profile(db: D1Database, handle: string) {
  const owner = await db
    .prepare("SELECT handle, account_id FROM handles WHERE handle = ? AND account_id IS NOT NULL")
    .bind(normalizeHandle(handle))
    .first<{ handle: string; account_id: string }>();
  if (!owner) return null;
  const { results } = await db
    .prepare(
      `SELECT publications.id, publications.title, publications.track_count AS trackCount,
         publications.published_at AS publishedAt,
         json_extract(publications.manifest, '$.tracks[0].artistName') AS artist
       FROM publications JOIN links ON links.id = publications.link_id
       WHERE links.account_id = ? AND publications.delisted = 0
       ORDER BY publications.published_at DESC LIMIT ?`,
    )
    .bind(owner.account_id, SHELF_LIMIT)
    .all<
      Pick<
        Awaited<ReturnType<typeof shelf>>[number],
        "id" | "title" | "trackCount" | "publishedAt" | "artist"
      >
    >();
  return {
    handle: owner.handle,
    playlists: results.map((playlist) => ({ ...playlist, handle: owner.handle })),
  };
}

export async function publicPlaylist(db: D1Database, id: string) {
  const row = await db
    .prepare(
      `SELECT publications.manifest, handles.handle FROM publications
       JOIN links ON links.id = publications.link_id
       JOIN handles ON handles.account_id = links.account_id
       WHERE publications.id = ? AND publications.delisted = 0`,
    )
    .bind(id)
    .first<{ manifest: string; handle: string }>();
  if (!row) return null;
  const manifest = parseShareManifest(JSON.parse(row.manifest));
  return manifest ? { id, handle: row.handle, manifest } : null;
}
