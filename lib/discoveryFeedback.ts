import { buildArtistMatchKeySet } from "./artistMatch.ts";
export const DISCOVERY_FEEDBACK_LIMIT = 200;

type FeedbackSignal = {
  action?: string | null;
  sourceContext?: string | null;
  artistId?: string | number | null;
  artistName?: string | null;
};
export const hiddenFromDiscover = (entry: FeedbackSignal) =>
  entry.action === "less_like_this" && entry.sourceContext === "dont_recommend";
export function hiddenArtistKeys(feedback: FeedbackSignal[]) {
  return buildArtistMatchKeySet(
    feedback
      .filter((entry) => entry.action === "block_artist" || hiddenFromDiscover(entry))
      .map((entry) => ({ id: entry.artistId, name: entry.artistName })),
  );
}
