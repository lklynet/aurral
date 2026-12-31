import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "../../../contexts/AuthContext";
import { queryKeys } from "../../../queryClient";
import { parseResponse, type InferResponseType } from "hono/client";
import { shareLinksClient } from "../../../utils/api/clients/shareLinks.ts";
import { formatDate, formatRelativeTime } from "../../../utils/dateTime";
import { shareLink } from "../../../utils/shareLink";
import { DotLoader } from "../../../components/DotLoader";
import { useToast } from "../../../contexts/ToastContext";
import { SettingsGroup, SettingsNote, SettingsPage, SettingsRow } from "../SettingsLayout";
import { readApiError } from "../../../utils/api/errors.ts";
type ShareLinksResponse = InferResponseType<typeof shareLinksClient.$get, 200>;
type ShareLinkResponse = ShareLinksResponse["links"][number];

const KIND_LABELS: Partial<Record<string, string>> = {
  artist: "Artist",
  album: "Album",
  track: "Track",
  playlist: "Playlist",
};
const TUNNEL_NOTES: Partial<Record<ShareLinksResponse["tunnel"], string>> = {
  starting: "Setting up your links. This can take a few minutes.",
  unreachable: "Links cannot play yet. Retrying the connection to aurral.org.",
  unavailable: "Install cloudflared on your server to enable playback links.",
};

const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;

function describeFiles({ shareFiles, expiresAt }: ShareLinkResponse) {
  if (!shareFiles) return null;
  if (!expiresAt) return "Files never expire";
  if (expiresAt <= Date.now()) return "Files expired";
  const date = new Date(expiresAt);
  return expiresAt - Date.now() < TWO_DAYS_MS
    ? `Files expire ${formatRelativeTime(date)}`
    : `Files until ${formatDate(date)}`;
}

function describeLink(link: ShareLinkResponse) {
  return [
    KIND_LABELS[link.kind] || "Link",
    link.artistName && link.kind !== "artist" ? link.artistName : null,
    link.kind === "playlist" ? "Updates daily" : null,
    describeFiles(link),
    link.allowDownload ? "Downloads allowed" : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function getStopButtonLabel(kind: ShareLinkResponse["kind"], stopping: boolean) {
  if (stopping) return "Stopping…";
  return kind === "playlist" ? "Stop sharing" : "Stop files";
}

function SharedLinksContent({
  isPending,
  isError,
  onRetry,
  items,
  tunnel,
  tunnelNote,
  stoppingId,
  onShare,
  onStop,
}: {
  isPending: boolean;
  isError: boolean;
  onRetry: () => void;
  items: ShareLinkResponse[];
  tunnel?: string;
  tunnelNote: string | null;
  stoppingId: ShareLinkResponse["id"] | null;
  onShare: (link: ShareLinkResponse) => void;
  onStop: (link: ShareLinkResponse) => void;
}) {
  if (isPending) {
    return (
      <p className="settings-loading">
        <DotLoader size="sm" label={null} /> Loading…
      </p>
    );
  }
  if (isError) {
    return (
      <SettingsNote tone="warning">
        Couldn&apos;t load your shared links.{" "}
        <button type="button" className="settings-link" onClick={onRetry}>
          Try again
        </button>
      </SettingsNote>
    );
  }
  if (items.length === 0) {
    return (
      <p className="settings-group__note">
        No shared links. Turn on Share my files when you share music.
      </p>
    );
  }
  return (
    <>
      {tunnelNote ? (
        <SettingsNote tone={tunnel === "starting" ? "default" : "warning"}>
          {tunnelNote}
        </SettingsNote>
      ) : null}
      {items.map((link) => {
        const stopping = stoppingId === link.id;
        return (
          <SettingsRow key={link.id} label={link.title} help={describeLink(link)}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => onShare(link)}
            >
              Share link
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => onStop(link)}
              disabled={stopping}
            >
              {getStopButtonLabel(link.kind, stopping)}
            </button>
          </SettingsRow>
        );
      })}
    </>
  );
}

export function SharedLinksSection({ back }: { back?: string } = {}) {
  const { user } = useAuth();
  const { showSuccess, showError } = useToast();
  const queryClient = useQueryClient();
  const queryKey = queryKeys.shareLinks(user?.id);
  const links = useQuery({
    queryKey,
    queryFn: ({ signal }) => parseResponse(shareLinksClient.$get(undefined, { init: { signal } })),
    enabled: user?.id != null,
    refetchInterval: (query) => {
      const data = query.state.data;
      return data?.links.some(
        (link) => link.shareFiles && (!link.expiresAt || link.expiresAt > Date.now()),
      ) && data.tunnel !== "online"
        ? 5000
        : false;
    },
  });
  const stop = useMutation({
    mutationFn: (link: ShareLinkResponse) =>
      parseResponse(
        shareLinksClient[":id"].$delete({ param: { id: encodeURIComponent(link.id) } }),
      ),
    onSuccess: (_, link) => {
      queryClient.setQueryData<ShareLinksResponse>(
        queryKey,
        (current) =>
          current && {
            ...current,
            links: current.links.filter((entry) => entry.id !== link.id),
          },
      );
      showSuccess(
        link.kind === "playlist"
          ? `Stopped sharing ${link.title}.`
          : `Stopped sharing files for ${link.title}. The link still works.`,
      );
    },
    onError: (error) => {
      showError(
        readApiError(error).message || "Could not stop sharing. The link still works. Try again.",
      );
      queryClient.invalidateQueries({ queryKey });
    },
  });

  const share = async (link: ShareLinkResponse) => {
    try {
      const outcome = await shareLink(link.url, link.title);
      if (outcome === "copied") showSuccess(`Copied the link for ${link.title}`);
    } catch {
      showError("Could not share the link. Open Aurral over HTTPS and retry.");
    }
  };

  const [mountedAt] = useState(() => Date.now());
  const now = links.dataUpdatedAt || mountedAt;
  const items = links.data?.links || [];
  const tunnel = links.data?.tunnel;
  const hasActiveFileShare = items.some(
    (link) => link.shareFiles && (!link.expiresAt || link.expiresAt > now),
  );
  const tunnelNote = hasActiveFileShare && tunnel ? (TUNNEL_NOTES[tunnel] ?? null) : null;
  const stoppingId = stop.isPending ? stop.variables.id : null;

  return (
    <SettingsPage title="Shared links" back={back}>
      <SettingsGroup note="Stopping ends file access right away. A stopped playlist link stops working.">
        <SharedLinksContent
          isPending={links.isPending}
          isError={links.isError}
          onRetry={() => void links.refetch()}
          items={items}
          tunnel={tunnel}
          tunnelNote={tunnelNote}
          stoppingId={stoppingId}
          onShare={(link) => void share(link)}
          onStop={(link) => stop.mutate(link)}
        />
      </SettingsGroup>
    </SettingsPage>
  );
}
