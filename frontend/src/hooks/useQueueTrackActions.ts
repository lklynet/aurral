import { useCallback } from "react";
import { ListEnd, ListStart, Radio } from "../components/icons";
import { useAudioQueueActions } from "../contexts/audioQueueContext";
import { useLounge } from "../contexts/LoungeContext";
import { useToast } from "../contexts/ToastContext";
import {
  normalizeQueueTrack,
  radioSeedFor,
  type QueueTrackInput,
  type RadioSeed,
} from "../utils/audioQueue";
import type { PlaybackSource } from "./useAlbumTrackListToolbar";

export function useStartRadio() {
  const { startRadio } = useAudioQueueActions();
  const { showError } = useToast();
  return useCallback(
    (seed: RadioSeed, options: { label: string; first?: QueueTrackInput | null }) =>
      startRadio(seed, options)
        .then((started) => {
          if (!started) showError("No similar music in your Library yet.");
        })
        .catch(() => showError("Couldn't start radio. Try again.")),
    [showError, startRadio],
  );
}

function hasPlayableTrack(
  track: QueueTrackInput | QueueTrackInput[] | null | undefined,
): track is QueueTrackInput | QueueTrackInput[] {
  if (!track) return false;
  return Array.isArray(track) ? track.some((entry) => Boolean(entry.src)) : Boolean(track.src);
}

function buildRadioContext(track: QueueTrackInput | QueueTrackInput[]) {
  const list = Array.isArray(track) ? track : [track];
  const tracks = list.map((entry) => normalizeQueueTrack(entry));
  const [first] = tracks;
  const single = !Array.isArray(track) && first && !first.isPreview ? track : null;
  const label = (Array.isArray(track) ? first?.album || first?.artist : first?.title) || "Track";
  return { tracks, label, single };
}

export function useQueueTrackActions() {
  const { queueNext, addToQueue } = useAudioQueueActions();
  const { lounge, role } = useLounge();
  const { showSuccess } = useToast();
  const startRadio = useStartRadio();
  const isLoungeListener = role === "listener";
  const loungeLocked = isLoungeListener && !lounge?.guestQueueEnabled;

  return useCallback(
    (
      track: QueueTrackInput | QueueTrackInput[] | null | undefined,
      options: { source?: PlaybackSource | null; disabled?: boolean } = {},
    ) => {
      if (!hasPlayableTrack(track)) return [];
      const source = options.source ?? null;
      const disabled = options.disabled ?? false;
      const run =
        (
          insert: (
            target: QueueTrackInput | QueueTrackInput[],
            opts: { source: PlaybackSource | null },
          ) => unknown,
          message: string,
        ) =>
        () => {
          if (insert(track, { source }) === "queued") showSuccess(message);
        };
      if (isLoungeListener) {
        return [
          {
            id: "queue-add",
            label: "Add to Lounge",
            icon: ListEnd,
            disabled: disabled || loungeLocked,
            onSelect: run(addToQueue, "Added to Lounge"),
          },
        ];
      }
      const { tracks, label, single } = buildRadioContext(track);
      const radio = () => startRadio(radioSeedFor(tracks), { label, first: single });
      return [
        {
          id: "queue-next",
          label: "Play next",
          icon: ListStart,
          disabled,
          onSelect: run(queueNext, "Playing next"),
        },
        {
          id: "queue-add",
          label: "Add to queue",
          icon: ListEnd,
          disabled,
          onSelect: run(addToQueue, "Added to queue"),
        },
        {
          id: "radio",
          label: "Start radio",
          icon: Radio,
          disabled,
          onSelect: radio,
        },
      ];
    },
    [addToQueue, isLoungeListener, loungeLocked, queueNext, showSuccess, startRadio],
  );
}

export function useCollectionQueueItems() {
  const { lounge, role: loungeRole } = useLounge();
  const startRadio = useStartRadio();
  return (
    queue: (position: "next" | "end") => unknown,
    disabled = false,
    radio?: { seed: RadioSeed; label: string },
  ) =>
    loungeRole === "listener"
      ? [
          {
            id: "queue-add",
            label: "Add to Lounge",
            icon: ListEnd,
            disabled: disabled || !lounge?.guestQueueEnabled,
            onSelect: () => queue("end"),
          },
        ]
      : [
          {
            id: "queue-next",
            label: "Play next",
            icon: ListStart,
            disabled,
            onSelect: () => queue("next"),
          },
          {
            id: "queue-add",
            label: "Add to queue",
            icon: ListEnd,
            disabled,
            onSelect: () => queue("end"),
          },
          ...(radio
            ? [
                {
                  id: "radio",
                  label: "Start radio",
                  icon: Radio,
                  disabled,
                  onSelect: () => startRadio(radio.seed, { label: radio.label }),
                },
              ]
            : []),
        ];
}
