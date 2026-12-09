import { flowPlaylistConfig } from "./flowPlaylistConfig.ts";

type ImportIdentity = {
  provider: string;
  externalId: string;
  externalUsername?: string | null;
};

const account = (username: string | null | undefined) =>
  String(username ?? "")
    .trim()
    .toLowerCase();

export const importIdentityKey = (
  ownerUserId: number,
  { provider, externalId, externalUsername }: ImportIdentity,
) => ["import", provider, ownerUserId, externalId.trim(), account(externalUsername)].join(":");

// A synced mirror of the source playlist. A one-time copy keeps no source, so it is never a duplicate.
export const findImportedPlaylist = (ownerUserId: number | null, identity: ImportIdentity) =>
  flowPlaylistConfig
    .getStaticPlaylistsOwnedByUser(ownerUserId)
    .find(
      ({ importSource }) =>
        importSource?.syncEnabled === true &&
        importSource.provider === identity.provider &&
        importSource.externalId === identity.externalId.trim() &&
        account(importSource.externalUsername) === account(identity.externalUsername),
    ) ?? null;
