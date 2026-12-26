import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "react-router";
import { parseResponse } from "hono/client";
import ArtworkImage from "../components/ArtworkImage";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core.ts";
import { DotLoader } from "../components/DotLoader";
import { Play } from "../components/icons";
import PluginSectionList from "../components/PluginSectionList";
import { SkeletonStatus, SkeletonText, SkeletonTrackList } from "../components/Skeletons";
import StatePanel from "../components/StatePanel";
import { useAudioQueueActions } from "../contexts/audioQueueContext";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import {
  usePluginPlacements,
  useTriggerPluginAction,
  type PluginPageData,
} from "../hooks/usePluginActions.ts";
import { queryKeys } from "../queryClient.ts";
import { normalizeStreamQueueTrack } from "../utils/audioQueue.ts";
import { pluginsClient } from "../utils/api/clients/plugins.ts";
import { asApiError } from "../utils/api/core.ts";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import "../components/PluginSectionList.css";

function HeaderActions({ data }: { data: PluginPageData }) {
  const { playQueue } = useAudioQueueActions();
  const { showError, showSuccess } = useToast();
  const trigger = useTriggerPluginAction();
  const placements = usePluginPlacements();
  const qc = useQueryClient();
  const [busyId, setBusyId] = useState<string | null>(null);

  const homeEntry = placements.homes.find(
    (home) => home.pluginId === data.pluginId && home.page === data.page,
  );

  const pinMutation = useMutation({
    mutationFn: (pinned: boolean) =>
      parseResponse(
        pluginsClient[":id"].preferences.$put({
          param: { id: data.pluginId },
          json: { pinned },
        }),
      ),
    onSuccess: (result) => {
      void qc.invalidateQueries({ queryKey: ["plugins"] });
      showSuccess(result.pinned ? "Pinned to sidebar" : "Removed from sidebar");
    },
    onError: (error) => showError(getApiErrorMessage(error, "Couldn't update sidebar pin")),
  });

  const hasPlay = data.header.availableTracks > 0;
  if (!hasPlay && !data.header.actions.length && !homeEntry) return null;

  return (
    <div className="plugin-page__actions">
      {hasPlay ? (
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => {
            const tracks = data.header.tracks.map((track) => normalizeStreamQueueTrack(track));
            if (!tracks.length) {
              showError("None of those tracks are available in your Library.");
              return;
            }
            playQueue(tracks, {
              source: {
                type: "plugin",
                id: `${data.pluginId}:${data.page}`,
                label: data.header.title,
              },
            });
          }}
        >
          <Play aria-hidden="true" fill="currentColor" />
          Play
        </button>
      ) : null}
      {data.header.actions.map((action, index) => {
        const key = `${action.id}-${index}`;
        return (
          <button
            key={key}
            type="button"
            className="btn btn-secondary"
            disabled={busyId === key}
            onClick={async () => {
              setBusyId(key);
              try {
                await trigger(action, {
                  page: data.page,
                  ...(action.payload && { payload: action.payload }),
                });
              } finally {
                setBusyId(null);
              }
            }}
          >
            {busyId === key ? <DotLoader size="xs" label={null} /> : null}
            {action.label}
          </button>
        );
      })}
      {homeEntry ? (
        <button
          type="button"
          className="btn btn-secondary"
          disabled={pinMutation.isPending}
          onClick={() => pinMutation.mutate(!homeEntry.pinned)}
        >
          {homeEntry.pinned ? "Pinned in sidebar" : "Pin to sidebar"}
        </button>
      ) : null}
    </div>
  );
}

function PluginPageError({
  error,
  retrying,
  onRetry,
}: {
  error: unknown;
  retrying: boolean;
  onRetry: () => void;
}) {
  const status = asApiError(error)?.response?.status;
  const message = getApiErrorMessage(
    error,
    "The plugin didn't answer in time. Try again in a moment.",
  );
  if (status === 404) {
    return (
      <div className="plugin-page">
        <StatePanel title="Page not found" message={message} />
      </div>
    );
  }
  return (
    <div className="plugin-page">
      <StatePanel
        role="alert"
        title="Couldn't load plugin page"
        message={message}
        onRetry={onRetry}
        retrying={retrying}
      />
    </div>
  );
}

function PluginPageBody({ data }: { data: PluginPageData }) {
  return (
    <div className="plugin-page">
      <header className="plugin-page__header">
        {data.header.artworkUrl ? (
          <div className="plugin-page__art">
            <ArtworkImage
              src={resolveAuthenticatedApiAssetUrl(data.header.artworkUrl)}
              sizes="144px"
              alt=""
            />
          </div>
        ) : null}
        <div className="plugin-page__header-copy">
          {data.header.label ? (
            <span className="plugin-page__label">{data.header.label}</span>
          ) : null}
          <h1 className="plugin-page__title">{data.header.title}</h1>
          {data.header.detail ? <p className="plugin-page__detail">{data.header.detail}</p> : null}
          <HeaderActions data={data} />
        </div>
      </header>
      <PluginSectionList
        pluginId={data.pluginId}
        pluginName={data.pluginName}
        origin={{ page: data.page }}
        sections={data.sections}
      />
    </div>
  );
}

function resolvePluginPageTitle(data: PluginPageData | undefined) {
  return data?.header.title || data?.pluginName || "Plugin";
}

function PluginPageSkeleton() {
  return (
    <div className="plugin-page">
      <SkeletonStatus label="Loading page">
        <h1 className="plugin-page__title">
          <SkeletonText width="10em" />
        </h1>
        <SkeletonTrackList count={6} variant="release" />
      </SkeletonStatus>
    </div>
  );
}

export default function PluginPage() {
  const { pluginId = "", "*": rawPage = "" } = useParams();
  const pageKey = rawPage.trim() || "home";
  const { user, hasFeature } = useAuth();
  const canLoad = Boolean(user && pluginId && hasFeature("pluginPages"));

  const pageQuery = useQuery({
    queryKey: queryKeys.pluginPage(user?.id, pluginId, pageKey),
    enabled: canLoad,
    retry: false,
    queryFn: ({ signal }) =>
      parseResponse(
        pluginsClient[":id"].page.$get(
          { param: { id: pluginId }, query: { key: pageKey } },
          { init: { signal } },
        ),
      ),
  });

  useDocumentTitle(resolvePluginPageTitle(pageQuery.data));

  if (!canLoad) {
    return (
      <div className="plugin-page">
        <StatePanel title="Page unavailable" message="This server doesn't support plugin pages." />
      </div>
    );
  }
  if (pageQuery.isPending) return <PluginPageSkeleton />;
  if (pageQuery.isError) {
    return (
      <PluginPageError
        error={pageQuery.error}
        retrying={pageQuery.isFetching}
        onRetry={() => void pageQuery.refetch()}
      />
    );
  }
  return <PluginPageBody data={pageQuery.data} />;
}
