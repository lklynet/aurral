import { db } from "../../config/db-sqlite.ts";
import type { SoundGroupsRow, SoundIndexRow } from "../../db/rows.ts";

const progress = db.prepare<[], SoundIndexRow>("SELECT * FROM sound_index WHERE id=1");

export function pendingGroups(scanning: boolean) {
  const state = progress.get();
  if (!state?.changes) return;
  if (scanning && state.changes < Math.max(512, state.indexed / 2)) return;
  return state;
}

export const groups = db.prepare<[], SoundGroupsRow>("SELECT * FROM sound_groups ORDER BY rowid");
export const groupById = db.prepare<[string], SoundGroupsRow>(
  "SELECT * FROM sound_groups WHERE id=?",
);

export const tagsSql = (
  kind: "artists" | "albums" | "tracks",
  id: string,
  source?: "catalog" | "file",
) =>
  `(SELECT group_concat(genre_key,'|') FROM library_entity_genres
    WHERE entity_kind='${kind}' AND entity_id=${id}${source ? ` AND source='${source}'` : ""})`;

const insert = db.prepare<SoundGroupsRow>(
  "INSERT INTO sound_groups(id,title,members) VALUES (@id,@title,@members)",
);
const finish = db.prepare<[number, number]>(
  "UPDATE sound_index SET changes=0,indexed=? WHERE changes=?",
);
export const replaceGroups = db.transaction(
  (next: SoundGroupsRow[], size: number, changes: number) => {
    if (!finish.run(size, changes).changes) return;
    db.prepare("DELETE FROM sound_groups").run();
    for (const group of next) insert.run(group);
  },
);
