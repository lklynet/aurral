import type { InferResponseType } from "hono/client";
import type { usersClient } from "./api/clients/users.ts";

export type SidebarOrder = InferResponseType<
  (typeof usersClient.me)["playlist-order"]["$get"],
  200
>;
export type SidebarFolder = NonNullable<SidebarOrder["folders"]>[number];

export function moveToFolder(folders: SidebarFolder[], ids: string[], target?: string) {
  const moving = new Set(ids);
  return folders.map((folder) => {
    const remaining = folder.ids.filter((id) => !moving.has(id));
    return { ...folder, ids: folder.name === target ? [...remaining, ...moving] : remaining };
  });
}

type Row<T> =
  | { id: number; name: string; folder: SidebarFolder; count: number }
  | { id: string; name: string; folder?: SidebarFolder; entry: T };

export function playlistGroups<T extends { id: string; name: string }>(
  entries: T[],
  folders: SidebarFolder[],
) {
  const groups = folders.map((folder) => ({ folder, items: [] as T[] }));
  const membership = new Map<string, (typeof groups)[number]>();
  for (const group of groups) for (const id of group.folder.ids) membership.set(id, group);
  const loose: T[] = [];
  for (const entry of entries) (membership.get(entry.id)?.items ?? loose).push(entry);

  return { groups, loose };
}

export function sidebarRows<T extends { id: string; name: string }>(
  entries: T[],
  folders: SidebarFolder[],
) {
  const { groups, loose } = playlistGroups(entries, folders);
  const rows: Row<T>[] = [];
  for (const [id, { folder, items }] of groups.entries()) {
    rows.push({ id, name: folder.name, folder, count: items.length });
    if (!folder.collapsed)
      for (const entry of items) rows.push({ id: entry.id, name: entry.name, folder, entry });
  }
  for (const entry of loose) rows.push({ id: entry.id, name: entry.name, entry });
  return rows;
}
