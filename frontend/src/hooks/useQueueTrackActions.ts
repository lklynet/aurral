import { GUEST } from "../utils/server.ts";
import { useCallback } from "react";
import { ListEnd, ListStart, Radio } from "../components/icons";
import { useAudioQueueActions } from "../contexts/audioQueueContext";
import { useAuth } from "../contexts/AuthContext";
import { useLounge } from "../contexts/LoungeContext";
import { useToast } from "../contexts/ToastContext";
import {
  canQueueTrack,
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
      if (!track) return [];
      const playable = (Array.isArray(track) ? track : [track]).filter((entry) => entry.src);
      if (!playable.length) return [];
      const queueable = playable.filter(canQueueTrack);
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
          if (insert(queueable, { source }) === "queued") showSuccess(message);
        };
      if (isLoungeListener) {
        if (!queueable.length) return [];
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
      const radio = {
        id: "radio",
        label: "Start radio",
        icon: Radio,
        disabled,
        onSelect: () => {
          const { tracks, label, single } = buildRadioContext(track);
          return startRadio(radioSeedFor(tracks), { label, first: single });
        },
      };
      if (!queueable.length) return [radio];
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
        ...(GUEST ? [] : [radio]),
      ];
    },
    [addToQueue, isLoungeListener, loungeLocked, queueNext, showSuccess, startRadio],
  );
}

export type CollectionRadio = { seed: RadioSeed; label: string };

export function useCollectionQueueItems() {
  const { hasFeature } = useAuth();
  const { lounge, role: loungeRole } = useLounge();
  const startRadio = useStartRadio();
  return (
    queue: (position: "next" | "end") => unknown,
    disabled = false,
    collectionRadio?: CollectionRadio | null,
  ) => {
    const needsPlaylists = collectionRadio?.seed.playlistId !== undefined;
    const radio = needsPlaylists && !hasFeature("playlistRadio") ? null : collectionRadio;
    return loungeRole === "listener"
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
          ...(!GUEST && radio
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
  };
}
