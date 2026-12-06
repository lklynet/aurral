import type { SmartRepeatView } from "../utils/smartRepeat/player.ts";
import { createContext, useContext } from "react";
import type {
  ArtworkTarget,
  LibraryQueueSpec,
  QueueEntry,
  QueueSource,
  QueueTrack,
  QueueTrackInput,
  RadioSeed,
  RepeatMode,
} from "../utils/audioQueue.ts";
import type { AudioOutputDevice } from "../utils/audioOutput.ts";
import type { ConnectDeviceSummary } from "../../../lib/playerConnect.ts";

export type AudioConnectValue = {
  selfClientId: string | null;
  selfWriterId: string;
  selfName: string;
  devices: ConnectDeviceSummary[];
  otherDevices: ConnectDeviceSummary[];
  rosterReady: boolean;
  controlledDevice: ConnectDeviceSummary | null;
  isControllingRemote: boolean;
  busyTargetId: string | null;
  attachToDevice: (targetClientId: string) => void;
  movePlaybackToDevice: (targetClientId: string) => Promise<boolean>;
  pullPlaybackHere: () => Promise<boolean>;
  disconnectRemote: () => void;
};

export type AudioOutputValue = {
  supportsSinkId: boolean;
  supportsSelectAudioOutput: boolean;
  airplayAvailable: boolean;
  airplayWireless: boolean;
  devices: AudioOutputDevice[];
  defaultLabel: string | null;
  needsPermission: boolean;
  selectedSinkId: string;
  selectedLabel: string | null;
  refreshDevices: () => Promise<void>;
  requestDeviceListAccess: () => Promise<boolean>;
  selectOutput: (deviceId: string, label?: string) => Promise<boolean>;
  chooseOutputNative: () => Promise<boolean>;
  showAirPlayPicker: () => boolean;
};

export type AudioVolumeValue = {
  volume: number;
  muted: boolean;
  canSetVolume: boolean;
  setVolume: (volume: number) => void;
  setMuted: (muted: boolean) => void;
  toggleMute: () => void;
};

export type AudioQueueActionsValue = Pick<
  AudioQueueValue,
  | "capturePlayback"
  | "getPosition"
  | "getBufferedEnd"
  | "setPlaybackRate"
  | "subscribeSeek"
  | "seek"
  | "setPlaybackRate"
  | "setVolume"
  | "setMuted"
  | "toggleMute"
  | "setShuffleEnabled"
  | "toggleRepeat"
  | "setAutoplayEnabled"
  | "setLevelingEnabled"
  | "startRadio"
  | "startLibraryQueue"
  | "playQueue"
  | "playTrack"
  | "togglePlayPause"
  | "playNext"
  | "playPrevious"
  | "clearQueue"
  | "skipTo"
  | "toggleShuffle"
  | "queueNext"
  | "addToQueue"
  | "removeFromQueue"
  | "reorderUpcoming"
  | "clearUpcoming"
  | "updateQueueArtwork"
  | "pickUpQueueElsewhere"
>;

export type AudioQueueValue = {
  playDownloaded?: (track: QueueTrack, fromEntryId: string | null) => void;
  promotePreview?: (entryId: string, track: QueueTrack) => void;
  queue: QueueEntry[];
  upcoming: { index: number; track: QueueEntry }[];
  currentTrack: QueueEntry | null;
  currentIndex: number;
  source: QueueSource | null;
  activeSource: QueueSource | null;
  playbackError: string | null;
  isActive: boolean;
  isHydrated: boolean;
  isPlaying: boolean;
  isLoading: boolean;
  isStarting: boolean;
  duration: number;
  capturePlayback?: () => MediaStream | null;
  getPosition: () => number;
  // 1 is normal speed. The lyrics sync editor slows a song down while it is open.
  setPlaybackRate: (rate: number) => void;
  getBufferedEnd: () => number;
  subscribeSeek: (listener: () => void) => () => void;
  seek: (position: number) => void;
  setPlaybackRate: (rate: number) => void;
  setVolume: (volume: number) => void;
  setMuted: (muted: boolean) => void;
  toggleMute: () => void;
  isShuffleEnabled: boolean;
  setShuffleEnabled: (enabled: boolean) => void;
  repeatMode: RepeatMode;
  smartRepeat: SmartRepeatView | null;
  toggleRepeat: () => void;
  autoplayEnabled: boolean;
  setAutoplayEnabled: (enabled: boolean) => void;
  levelingEnabled: boolean;
  setLevelingEnabled: (enabled: boolean) => void;
  startRadio: (
    seed: RadioSeed,
    options: { label: string; first?: QueueTrackInput | null },
  ) => Promise<boolean>;
  startLibraryQueue: (
    spec: LibraryQueueSpec,
    options: {
      label: string;
      shuffle?: boolean;
      first?: QueueTrackInput | null;
      initialTracks?: QueueTrackInput[];
      startTrackId?: string | number | null;
    },
  ) => Promise<boolean>;
  playQueue: (
    tracks: QueueTrackInput[],
    options?: {
      startTrackId?: string | number | null;
      source?: QueueSource | null;
      shuffle?: boolean;
    },
  ) => boolean;
  playTrack: (
    track: QueueTrackInput,
    options?: { queue?: QueueTrackInput[]; source?: QueueSource | null },
  ) => boolean;
  togglePlayPause: () => void;
  playNext: () => void;
  playPrevious: () => void;
  clearQueue: () => () => void;
  skipTo: (playbackIndex: number) => void;
  toggleShuffle: () => void;
  matchesSource: (candidate: Partial<QueueSource> | null | undefined) => boolean;
  queueNext: (
    tracks: QueueTrackInput | QueueTrackInput[],
    options?: { source?: QueueSource | null },
  ) => false | "started" | "queued";
  addToQueue: (
    tracks: QueueTrackInput | QueueTrackInput[],
    options?: { source?: QueueSource | null },
  ) => false | "started" | "queued";
  removeFromQueue: (entryId: string) => void;
  reorderUpcoming: (entryIds: string[]) => void;
  clearUpcoming: () => () => void;
  updateQueueArtwork: (
    target: ArtworkTarget,
    artwork: string | null,
    artworkSource?: string | null,
  ) => void;
  queueElsewhere: { device: string; title: string; position: number; savedAt: number } | null;
  pickUpQueueElsewhere: () => void;
};

export const AudioQueueContext = createContext<AudioQueueValue | null>(null);
export const AudioVolumeContext = createContext<AudioVolumeValue | null>(null);
export const AudioOutputContext = createContext<AudioOutputValue | null>(null);
export const AudioConnectContext = createContext<AudioConnectValue | null>(null);
export const AudioActiveContext = createContext<boolean>(false);
export const AudioQueueActionsContext = createContext<AudioQueueActionsValue | null>(null);

export function useAudioQueue() {
  const context = useContext(AudioQueueContext);
  if (!context) {
    throw new Error("useAudioQueue must be used within AudioQueueProvider");
  }
  return context;
}

export function useAudioVolume() {
  const context = useContext(AudioVolumeContext);
  if (!context) {
    throw new Error("useAudioVolume must be used within AudioQueueProvider");
  }
  return context;
}

export function useAudioOutput() {
  const context = useContext(AudioOutputContext);
  if (!context) {
    throw new Error("useAudioOutput must be used within AudioQueueProvider");
  }
  return context;
}

export function useAudioConnect() {
  const context = useContext(AudioConnectContext);
  if (!context) {
    throw new Error("useAudioConnect must be used within AudioQueueProvider");
  }
  return context;
}

export function useAudioActive() {
  return useContext(AudioActiveContext);
}

export function useAudioQueueActions() {
  const context = useContext(AudioQueueActionsContext);
  if (!context) {
    throw new Error("useAudioQueueActions must be used within AudioQueueProvider");
  }
  return context;
}
