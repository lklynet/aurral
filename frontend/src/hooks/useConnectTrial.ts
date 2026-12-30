import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "../contexts/AuthContext";
import {
  connectAccountQueryOptions,
  connectStatusQueryOptions,
} from "../utils/connectQueryOptions.ts";
import { connectTrialNotice, isConnectOn } from "../utils/connectTrial.ts";

const wasDismissed = (key: string) => {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
};

export function useConnectTrial(enabled = true) {
  const { user } = useAuth();
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const { data: connect } = useQuery({
    ...connectStatusQueryOptions,
    enabled: enabled && user?.role === "admin",
  });
  const { data } = useQuery({
    ...connectAccountQueryOptions(user?.id),
    enabled: enabled && isConnectOn(connect),
    // Hides the notice when someone comes back from subscribing in another tab.
    refetchOnWindowFocus: (query) =>
      connectTrialNotice(connect, query.state.data?.account?.entitlement) ? "always" : false,
  });
  const notice = connectTrialNotice(connect, data?.account?.entitlement);
  if (!notice || notice.key === dismissedKey || wasDismissed(notice.key)) return null;
  return {
    ...notice,
    hubOrigin: connect?.hubOrigin,
    dismiss() {
      setDismissedKey(notice.key);
      try {
        localStorage.setItem(notice.key, "1");
      } catch {}
    },
  };
}
