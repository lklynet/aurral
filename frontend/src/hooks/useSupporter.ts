import { useMutation, useQuery } from "@tanstack/react-query";
import { parseResponse, type InferRequestType } from "hono/client";
import { useAuth } from "../contexts/AuthContext";
import { queryClient, queryKeys } from "../queryClient.ts";
import { settingsClient } from "../utils/api/clients/settings.ts";

const client = settingsClient.supporter;
const checkout = import.meta.env.VITE_SUPPORTER_CHECKOUT_URL;

export const supporterCheckoutUrl = checkout?.startsWith("https://") ? checkout : null;

export function useSupporter(enabled = true) {
  const { user, hasFeature } = useAuth();
  return useQuery({
    queryKey: queryKeys.supporter(user?.id),
    enabled: enabled && hasFeature("supporterKeys"),
    refetchOnWindowFocus: true,
    queryFn: ({ signal }) => parseResponse(client.$get({}, { init: { signal } })),
  });
}

type SupporterUpdate =
  | InferRequestType<typeof client.$put>["json"]
  | InferRequestType<typeof client.reminder.$put>["json"];

export function useUpdateSupporter() {
  const { user } = useAuth();
  const queryKey = queryKeys.supporter(user?.id);
  return useMutation({
    mutationFn: (json: SupporterUpdate) =>
      "key" in json
        ? parseResponse(client.$put({ json }))
        : parseResponse(client.reminder.$put({ json })),
    onSuccess: async (status) => {
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, status);
    },
  });
}
