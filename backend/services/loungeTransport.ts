import type { LoungeEndReason, LoungeSnapshot, LoungeSummary } from "../../lib/lounge.ts";

export type LoungeTransportHooks = {
  onShareListenerChanged?: () => void;
  onBroadcastUserState?: (userId: number, snapshot: LoungeSnapshot) => void;
  onNotifyUserEnded?: (userId: number, loungeId: string, reason: LoungeEndReason) => void;
  onBroadcastListChanged?: (lounges: LoungeSummary[]) => void;
  onDisconnectUser?: (userId: number) => void;
};

const hooks: LoungeTransportHooks = {};

export function bindLoungeTransport(bindings: LoungeTransportHooks) {
  Object.assign(hooks, bindings);
}

export const loungeTransport = hooks;
