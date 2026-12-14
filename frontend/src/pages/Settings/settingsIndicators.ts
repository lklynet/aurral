import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { queryKeys } from "../../queryClient.ts";
import { connectStatusQueryOptions } from "../../queryOptions.ts";
import { pluginsClient } from "../../utils/api/clients/plugins.ts";
import type { SettingsState } from "./utils";

type GoogleSettings = NonNullable<SettingsState["integrations"]["google"]>;

export function isGoogleOAuthConfigured(google: GoogleSettings | undefined) {
  return Boolean(google?.enabled || google?.clientId || google?.clientSecret);
}

export function useConnectIndicator({ enabled = true }: { enabled?: boolean } = {}) {
  const query = useQuery({ ...connectStatusQueryOptions, enabled, staleTime: 60_000 });
  const data = query.data;
  const needsAttention = Boolean(
    data?.enabled &&
    (!data.available ||
      data.state === "subscription_required" ||
      data.state === "replaced" ||
      data.state === "error"),
  );
  return { needsAttention, connected: Boolean(data?.available && data.enabled) };
}

export function usePlugins(enabled = true) {
  return useQuery({
    queryKey: queryKeys.plugins,
    queryFn: ({ signal }) => parseResponse(pluginsClient.$get({}, { init: { signal } })),
    enabled,
  });
}
