import type { LoungeEndReason, LoungeSnapshot, LoungeSummary } from "../../lib/lounge.ts";

export type LoungeTransportHooks = {
  onShareListenerChanged?: () => void;
  onBroadcastUserState?: (userId: number, snapshot: LoungeSnapshot) => void;
  onNotifyUserEnded?: (userId: number, loungeId: string, reason: LoungeEndReason) => void;
  onBroadcastListChanged?: (lounges: LoungeSummary[]) => void;
  onDisconnectUser?: (userId: number) => void;
  isClientConnected?: (clientId: string, userId: number) => boolean;
  getInitialStateForUser?: (userId: number) => {
    lounges: LoungeSummary[];
    current: LoungeSnapshot | null;
  };
};

const hooks: LoungeTransportHooks = {};

export function bindLoungeTransport(bindings: LoungeTransportHooks) {
  Object.assign(hooks, bindings);
}

export const loungeTransport = hooks;
