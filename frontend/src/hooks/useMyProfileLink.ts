import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { friendPath, personPath } from "../../../lib/profilePaths.ts";
import { useAuth } from "../contexts/AuthContext";
import { queryKeys } from "../queryClient.ts";
import { hubLinkClient } from "../utils/api/clients/hubLink.ts";

export function useMyProfileLink(enabled: boolean) {
  const { user, isAuthenticated } = useAuth();
  const hubLink = useQuery({
    queryKey: queryKeys.hubLink(user?.id),
    queryFn: ({ signal }) => parseResponse(hubLinkClient.$get({}, { init: { signal } })),
    enabled: enabled && isAuthenticated && user?.id != null,
  });

  const handle = hubLink.data?.state === "linked" ? hubLink.data.handle : null;
  if (handle) return { path: friendPath(handle), label: `@${handle}` };
  if (user?.username) return { path: personPath(user.username), label: "Profile" };
  return null;
}
