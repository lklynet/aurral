import type { MonitoringRules } from "./monitoringRules.ts";
import { summarizeMonitoring, type MonitoringPlan } from "./monitoring.ts";

interface ArtistMonitoringState {
  added?: boolean;
  monitored?: boolean;
  useDefault?: boolean;
  rules?: MonitoringRules | null;
  monitoring?: MonitoringPlan;
}

type ArtistMonitoringRequest = {
  monitoring: { monitored: boolean; useDefault?: boolean; rules?: MonitoringRules | null };
};

export const isArtistMonitored = (state: ArtistMonitoringState | null | undefined) =>
  state?.added !== false && state?.monitored === true;

export const buildArtistMonitoringItems = ({
  state,
  onSelect,
  onEditRules,
}: {
  state: ArtistMonitoringState | null | undefined;
  onSelect: (request: ArtistMonitoringRequest) => unknown;
  onEditRules: () => void;
}) => {
  const monitored = isArtistMonitored(state);
  return [
    {
      id: monitored ? "monitor:off" : "monitor:on",
      label: monitored ? "Unfollow artist" : "Follow artist",
      description: monitored
        ? "Stop automatic artist downloads. Keep your music."
        : "Download releases using your rules.",
      closeBeforeSelect: true,
      onSelect: () => onSelect({ monitoring: { monitored: !monitored } }),
    },
    {
      id: "monitor:rules",
      label: "Download rules…",
      closeBeforeSelect: true,
      onSelect: onEditRules,
    },
  ];
};

export const describeArtistMonitoring = (state: ArtistMonitoringState | null | undefined) => {
  if (!isArtistMonitored(state)) return "Not following";
  return state?.useDefault === false ? "Custom rules" : "Following";
};

export const describeArtistMonitoringChange = ({
  name,
  request,
  response,
}: {
  name: string;
  request: ArtistMonitoringRequest;
  response?: ArtistMonitoringState;
}) => {
  if (!request.monitoring.monitored) return `Unfollowed ${name}`;
  const change =
    response?.useDefault === false ? `Following ${name} with custom rules` : `Following ${name}`;
  return response?.monitoring
    ? `${change}. ${summarizeMonitoring(response.monitoring, response).message}`
    : change;
};
