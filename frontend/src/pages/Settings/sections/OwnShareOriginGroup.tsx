import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { isShareOrigin, isTunnelOrigin } from "../../../../../lib/shareOrigin.ts";
import PillToggle from "../../../components/PillToggle";
import { useAuth } from "../../../contexts/AuthContext";
import { useToast } from "../../../contexts/ToastContext";
import { queryKeys } from "../../../queryClient.ts";
import { shareLinksClient } from "../../../utils/api/clients/shareLinks.ts";
import { readApiError } from "../../../utils/api/errors.ts";
import { activeServer, HOSTED } from "../../../utils/server.ts";
import { SettingsGroup, SettingsRow } from "../SettingsLayout";

const NOTE =
  "Lounge guests and people you share files with connect straight to your domain instead of a Cloudflare tunnel or Aurral Connect. They can see the address.";

function currentOrigin() {
  const origin = HOSTED ? activeServer?.address : window.location.origin;
  return isShareOrigin(origin) && !isTunnelOrigin(origin) ? origin : null;
}

function originHelp(origin: string | null, failing: boolean, candidate: string | null) {
  if (failing) {
    return `aurral.org can't reach ${origin}, so sharing uses Connect or a Cloudflare tunnel for now. Check that your proxy lets /share through without signing in.`;
  }
  if (origin) return `Sharing from ${origin}.`;
  if (candidate) return `Share from ${candidate}.`;
  return "Open Aurral at your own https:// address to turn this on.";
}

export function OwnShareOriginGroup() {
  const { hasFeature } = useAuth();
  const { showSuccess, showError } = useToast();
  const queryClient = useQueryClient();
  const supported = hasFeature("ownShareOrigin");
  const status = useQuery({
    queryKey: queryKeys.ownShareOrigin,
    queryFn: ({ signal }) =>
      parseResponse(shareLinksClient.origin.$get(undefined, { init: { signal } })),
    enabled: supported,
  });
  const save = useMutation({
    mutationFn: (origin: string | null) =>
      parseResponse(shareLinksClient.origin.$put({ json: { origin } })),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.ownShareOrigin, next);
      showSuccess(next.origin ? `Sharing from ${next.origin}` : "Stopped sharing from your domain");
    },
    onError: (error) =>
      showError(readApiError(error).message || "Couldn't change the sharing address. Try again."),
  });
  if (!supported || !status.data) return null;

  const { origin, failing } = status.data;
  const candidate = currentOrigin();
  return (
    <SettingsGroup title="Your own domain" note={NOTE}>
      <SettingsRow
        label="Share from your own domain"
        htmlFor="own-share-origin"
        help={save.isPending ? "Checking with aurral.org…" : originHelp(origin, failing, candidate)}
        tone={failing ? "error" : "default"}
      >
        <PillToggle
          id="own-share-origin"
          aria-label="Share from your own domain"
          checked={origin !== null}
          disabled={save.isPending || (origin === null && candidate === null)}
          onChange={(event) => save.mutate(event.target.checked ? candidate : null)}
        />
      </SettingsRow>
    </SettingsGroup>
  );
}
