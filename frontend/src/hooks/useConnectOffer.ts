import { useQuery } from "@tanstack/react-query";
import { useAuth } from "../contexts/AuthContext";
import { connectStatusQueryOptions } from "../utils/connectQueryOptions.ts";
import { canOfferConnect } from "../utils/connectTrial.ts";
import { onThisComputer } from "../utils/desktop.ts";

// A page served over HTTPS already has a domain, a reverse proxy or Tailscale in front of it.
export const mayNeedConnect = onThisComputer || window.location.protocol === "http:";

export function useConnectOffer(enabled = true) {
  const { user } = useAuth();
  const wanted = enabled && mayNeedConnect && user?.role === "admin";
  const { data, isPending } = useQuery({ ...connectStatusQueryOptions, enabled: wanted });
  return { offer: wanted && canOfferConnect(data), loading: wanted && isPending };
}
