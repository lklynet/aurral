import { parseFriendLibraryToken, verifyConnectToken } from "../../../lib/connectTokens.ts";
import { fetchHubConnectKeys } from "../connect/connectAuth.ts";
import { hubLinksEnabled } from "../hubLink.ts";
import { getShareInstance, SHARE_ORIGIN } from "../shareLinks/store.ts";
import { getLocalFriendGrant, markLocalFriendGrantAccepted } from "./friendLibraryStore.ts";

export async function verifyPeerLibraryRequest(authorization: string | undefined) {
  if (!hubLinksEnabled()) return null;
  const match = /^Bearer\s+([^\s]+)$/i.exec(authorization ?? "");
  const token = match?.[1];
  if (!token) return null;

  const origin = SHARE_ORIGIN.replace(/\/+$/, "");
  const instanceId = getShareInstance().id;

  let keys = await fetchHubConnectKeys(origin, false).catch(() => null);
  if (!keys?.length) return null;

  let verified = await verifyConnectToken(token, keys, parseFriendLibraryToken, {
    expectedIss: origin,
    expectedAud: instanceId,
  });
  if (!verified) {
    keys = await fetchHubConnectKeys(origin, true).catch(() => null);
    if (!keys?.length) return null;
    verified = await verifyConnectToken(token, keys, parseFriendLibraryToken, {
      expectedIss: origin,
      expectedAud: instanceId,
    });
  }
  if (!verified) return null;

  const grant = getLocalFriendGrant(verified.grantId);
  if (!grant || grant.account_id !== verified.sub) return null;
  if (!grant.accepted) markLocalFriendGrantAccepted(grant.grant_id);
  return { grantId: grant.grant_id, accountId: grant.account_id, handle: grant.handle };
}
