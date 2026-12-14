import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { SmartShuffleIcon } from "../../components/SmartShuffleIcon.tsx";
import TooltipButton from "../../components/TooltipButton.tsx";
import {
  useAudioQueue,
  useAudioConnect,
  useAudioOutput,
} from "../../contexts/audioQueueContext.ts";
import { queryKeys } from "../../queryClient.ts";
import { libraryRadioClient } from "../../utils/api/clients/libraryRadio.ts";
import { createShuffleSession } from "../../utils/smartShuffle.ts";

export function SmartShuffleButton() {
  const { playQueue } = useAudioQueue();
  const { isControllingRemote } = useAudioConnect();
  const { airplayWireless, selectedSinkId } = useAudioOutput();
  const unavailable = isControllingRemote || airplayWireless || Boolean(selectedSinkId);
  const { data: station, refetch } = useQuery({
    queryKey: queryKeys.libraryView({ type: "smart-shuffle" }),
    queryFn: ({ signal }) =>
      parseResponse(libraryRadioClient["smart-shuffle"].$get({ query: {} }, { init: { signal } })),
    refetchInterval: ({ state: { data } }) =>
      data?.remaining && !data.links.length ? 30_000 : false,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  });
  if (!station?.links.length) return null;

  return (
    <TooltipButton
      className="native-library-page-play smart-shuffle"
      onClick={() => {
        const session = createShuffleSession(station);
        playQueue(session.take(4), { source: session.source, session });
        void refetch();
      }}
      disabled={unavailable}
      title={
        unavailable
          ? "Switch to local playback to use Smart Shuffle"
          : "Play an endless beat-matched mix"
      }
      aria-label="Smart Shuffle"
    >
      <SmartShuffleIcon />
      Smart Shuffle
    </TooltipButton>
  );
}
