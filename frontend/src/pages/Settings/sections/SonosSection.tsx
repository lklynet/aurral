import { useId, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { DotLoader } from "../../../components/DotLoader";
import { useAuth } from "../../../contexts/AuthContext";
import { useToast } from "../../../contexts/ToastContext";
import { queryKeys } from "../../../queryClient";
import { sonosClient } from "../../../utils/api/clients/sonos.ts";
import { readApiError } from "../../../utils/api/errors.ts";
import { formatRelativeTime } from "../../../utils/dateTime";
import { SettingsGroup, SettingsNote, SettingsPage, SettingsRow } from "../SettingsLayout";
import { SettingsInput } from "../components/SettingsField";

export function SonosSection() {
  const { user, hasPermission } = useAuth();
  const { showSuccess, showError } = useToast();
  const queryClient = useQueryClient();
  const hostId = useId();
  const [host, setHost] = useState("");
  const queryKey = queryKeys.sonos(user?.id);
  const sonos = useQuery({
    queryKey,
    queryFn: ({ signal }) => parseResponse(sonosClient.$get(undefined, { init: { signal } })),
    enabled: user?.id != null,
  });
  const unlink = useMutation({
    mutationFn: (id: number) =>
      parseResponse(sonosClient.links[":id"].$delete({ param: { id: String(id) } })),
    onSuccess: () => {
      showSuccess("Unlinked. That Sonos household can no longer play your music.");
      return queryClient.invalidateQueries({ queryKey });
    },
    onError: (error) => showError(readApiError(error).message || "Could not unlink. Try again."),
  });
  const register = useMutation({
    mutationFn: (speaker: string) =>
      parseResponse(sonosClient.register.$post({ json: { host: speaker } })),
    onSuccess: () => showSuccess("Added to your S1 Sonos. Open the Sonos app and add the service."),
    onError: (error) => showError(readApiError(error).message || "Could not reach that speaker."),
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (host.trim()) register.mutate(host.trim());
  };

  const links = sonos.data?.links ?? [];

  return (
    <SettingsPage title="Sonos">
      {hasPermission("accessSettings") ? (
        <>
          <SettingsGroup
            title="Sonos S2 setup"
            note="Add Aurral in the Sonos developer portal, using these addresses. The Sonos guide in the docs walks through every field. Sonos must reach these over HTTPS on port 443."
          >
            {sonos.data ? (
              <>
                <SettingsRow label="SMAPI Endpoint" help={sonos.data.service.endpoints.smapi} />
                <SettingsRow
                  label="Reporting Endpoint"
                  help={sonos.data.service.endpoints.reporting}
                />
                <SettingsRow label="Redirect" help={sonos.data.service.endpoints.login} />
              </>
            ) : null}
          </SettingsGroup>
          <SettingsGroup
            title="Sonos S1 only"
            note="Only for speakers on the older Sonos S1 app. Enter a speaker's IP address to add Aurral to it directly. S2 speakers don't accept this."
          >
            <form onSubmit={submit}>
              <SettingsRow label="Speaker address" htmlFor={hostId}>
                <SettingsInput
                  id={hostId}
                  value={host}
                  placeholder="192.168.1.50"
                  autoComplete="off"
                  onChange={(event) => setHost(event.target.value)}
                />
                <button
                  type="submit"
                  className="btn btn-secondary btn-sm"
                  disabled={!host.trim() || register.isPending}
                >
                  {register.isPending ? "Adding…" : "Add"}
                </button>
              </SettingsRow>
            </form>
          </SettingsGroup>
        </>
      ) : null}
      <SettingsGroup
        title="Linked Sonos"
        note="Sonos signs in with your Aurral username and password. Unlinking stops that household right away."
      >
        {sonos.isPending ? (
          <p className="settings-loading">
            <DotLoader size="sm" label={null} /> Loading…
          </p>
        ) : sonos.isError ? (
          <SettingsNote tone="warning">
            Couldn&apos;t load your linked Sonos.{" "}
            <button type="button" className="settings-link" onClick={() => sonos.refetch()}>
              Try again
            </button>
          </SettingsNote>
        ) : links.length === 0 ? (
          <p className="settings-group__note">Nothing linked yet.</p>
        ) : (
          links.map((link) => (
            <SettingsRow
              key={link.id}
              label={link.nickname}
              help={`Last used ${formatRelativeTime(new Date(link.lastUsedAt))}`}
            >
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={unlink.isPending && unlink.variables === link.id}
                onClick={() => unlink.mutate(link.id)}
              >
                Unlink
              </button>
            </SettingsRow>
          ))
        )}
      </SettingsGroup>
    </SettingsPage>
  );
}
