import { DOWNLOAD_CLIENTS, lookupLabel, type ActivityRequest } from "../../../../lib/activity.ts";
import { formatTime } from "../../utils/dateTime.ts";

export const downloadClientLabel = (request: ActivityRequest) =>
  request.sourceSummary || lookupLabel(DOWNLOAD_CLIENTS, request.source) || null;

const collectionCause = ({ name, kind, syncedFrom }: NonNullable<ActivityRequest["cause"]>) => {
  if (!name) return null;
  if (kind === "flow") return `${name} · Flow refresh`;
  return syncedFrom ? `${name} · Synced from ${syncedFrom}` : `For ${name}`;
};

const describeCauseKind = (
  cause: NonNullable<ActivityRequest["cause"]>,
  trackName: string | null | undefined,
  albumName: string | null | undefined,
  requestedBy: ActivityRequest["requestedBy"] | undefined,
) => {
  if (cause.kind === "flow" || cause.kind === "playlist") return collectionCause(cause);
  if (cause.kind === "missing") {
    return trackName && albumName ? `Missing from ${albumName}` : "Missing tracks";
  }
  if (cause.kind === "monitoring") return "Followed artist";
  if (cause.kind === "request") {
    return requestedBy?.username ? `Requested by ${requestedBy.username}` : "Requested";
  }
  if (cause.kind === "share") return "From a share link";
  return null;
};

export const describeRequestCause = ({
  cause,
  upgrade,
  trackName,
  albumName,
  requestedBy,
}: Partial<
  Pick<ActivityRequest, "cause" | "upgrade" | "trackName" | "albumName" | "requestedBy">
>) => {
  if (upgrade || cause?.kind === "upgrade") {
    return upgrade?.fromQuality ? `Upgrade from ${upgrade.fromQuality}` : "Quality upgrade";
  }
  return cause ? describeCauseKind(cause, trackName, albumName, requestedBy) : null;
};

export const formatTimelineTime = (value: string | number | null | undefined) => {
  if (value == null) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return formatTime(date, {
    hour: "numeric",
    minute: "2-digit",
  });
};

const parseReviewFields = (raw: string) => {
  const fields = new Map<string, number>();
  for (const part of raw.split(",")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const value = Number(part.slice(eq + 1).trim());
    if (key && Number.isFinite(value)) fields.set(key, value);
  }
  return fields;
};

export const formatReviewReasonSummary = (subtitle: string | null | undefined) => {
  const raw = String(subtitle || "").trim();
  if (!raw) return null;
  const [code, details = ""] = raw.split(":", 2);
  if (code === "blocked-duration-mismatch") {
    const fields = parseReviewFields(details);
    const actual = fields.get("actualDurationMs");
    const expected = fields.get("expectedDurationMs");
    if (actual && expected) {
      const difference = Math.round((actual - expected) / 1000);
      if (difference)
        return `This version is ${Math.abs(difference)} ${Math.abs(difference) === 1 ? "second" : "seconds"} ${difference > 0 ? "longer" : "shorter"} than expected.`;
    }
    return "The length differs from the requested track.";
  }
  if (code === "blocked-artist-mismatch") return "The artist name is different.";
  if (code === "blocked-title-mismatch") return "The title is different.";
  return raw
    .replace(/^downloaded file /, "This version ")
    .replace(/^\w/, (letter) => letter.toUpperCase());
};
