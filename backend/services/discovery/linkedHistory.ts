import * as v from "valibot";
import { dbOps } from "../../db/helpers/index.ts";
import type { LinkedHistory, ListenHistoryArtist } from "../../db/helpers/discovery.ts";
import { listenbrainzRequest, listenbrainzTopArtistsSchema } from "../apiClients/listenbrainz.ts";
import { cachedArtistGuess } from "../artistMatch.ts";
import { fetchKoitoTopArtists } from "../koitoClient.ts";
import {
  getListenHistory,
  LISTEN_HISTORY_PROVIDERS,
  type ListenHistoryProvider,
} from "../listeningHistory.ts";
import { logger, safeLogDiagnostic } from "../logger.ts";
import { scrobbleConnectionStore } from "../scrobbleConnectionStore.ts";
import { adjustScrobbleCounts } from "../tasteExclusions.ts";
import { getUserDiscoveryNamespace } from "./userRefreshRequests.ts";

// ListenBrainz shares no more than this for one listener.
const MAX_HISTORY_ARTISTS = 1000;

const fetchListenHistoryArtists = async (
  userId: number,
  provider: ListenHistoryProvider,
  account: string,
  period: "month" | "all_time" = "month",
): Promise<ListenHistoryArtist[]> => {
  const count = period === "month" ? 50 : MAX_HISTORY_ARTISTS;
  if (provider === "listenbrainz") {
    const data = v.parse(
      listenbrainzTopArtistsSchema,
      await listenbrainzRequest(`/1/stats/user/${encodeURIComponent(account)}/artists`, {
        count,
        range: period,
      }),
    );
    return (data.payload?.artists ?? [])
      .map((artist) => {
        const artistName = artist.artist_name ?? "";
        const mbid = Array.isArray(artist.artist_mbids)
          ? artist.artist_mbids.find(Boolean)
          : artist.artist_mbid || null;
        return {
          mbid: mbid || cachedArtistGuess(artistName) || null,
          artistName,
          playcount: parseInt(String(artist.listen_count || 0), 10) || 0,
        };
      })
      .filter((artist) => artist.artistName);
  }

  const connection = scrobbleConnectionStore.getConnection(userId, "koito");
  return fetchKoitoTopArtists(
    account,
    count,
    connection ? { userId, ...connection } : undefined,
    period,
  );
};

/**
 * What someone played on their linked accounts, from the last answer when an account is down.
 * `preferSaved` asks only the accounts that have never answered.
 */
export async function readLinkedHistory(userId: number, { preferSaved }: { preferSaved: boolean }) {
  const namespace = getUserDiscoveryNamespace(userId);
  const saved = dbOps.getLinkedHistory(namespace);
  const accounts = getListenHistory(userId);
  const failures: { provider: ListenHistoryProvider; message: string }[] = [];
  const answers = await Promise.all(
    LISTEN_HISTORY_PROVIDERS.map(async (provider): Promise<LinkedHistory[]> => {
      const account = accounts[provider];
      if (!account) return [];
      const last = saved.filter(
        (entry) => entry.provider === provider && entry.account === account,
      );
      if (preferSaved && last.length) return last;
      try {
        const [month, allTime] = await Promise.all([
          fetchListenHistoryArtists(userId, provider, account),
          fetchListenHistoryArtists(userId, provider, account, "all_time"),
        ]);
        return [
          {
            provider,
            account,
            month: adjustScrobbleCounts(userId, provider, account, month),
            allTime: adjustScrobbleCounts(userId, provider, account, allTime, 0),
          },
        ];
      } catch (error) {
        const message = `Failed to fetch ${provider} artists: ${safeLogDiagnostic(error)}`;
        logger.info("discovery", message, { userId });
        if (!last.length) failures.push({ provider, message });
        return last;
      }
    }),
  );
  const history = answers.flat();
  if (history.length !== saved.length || history.some((entry) => !saved.includes(entry)))
    dbOps.saveLinkedHistory(namespace, history);
  return { history, failures };
}
