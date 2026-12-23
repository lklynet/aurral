// These pure utilities keep UI preferences and file formats compatible across both hosts.
import {
  hexToOklch,
  oklchToHex,
  pickVividColor,
  normalizeHexColor,
} from "../../../frontend/src/utils/themeColor.ts";
import {
  BUILT_IN_THEMES,
  getThemePalette,
  getThemeSeed,
  normalizeThemeDocument,
  normalizeTheme,
  createThemeId,
  createThemePalette,
  tintSeedWithArtwork,
  THEME_SEED_ROLES,
  MAX_CUSTOM_THEMES,
} from "../../../frontend/src/utils/theme.ts";
import { QUALITY_TIERS, QUALITY_PRESETS, qualityPresetOf } from "../../../lib/qualityTiers.ts";
import {
  CATALOG_OPTIONS,
  RELEASE_TYPE_OPTIONS,
  EXTRA_TYPE_OPTIONS,
  EDITION_OPTIONS,
  describeMonitoringRules,
  describeDownloadCount,
} from "../../../frontend/src/utils/monitoringRules.ts";
import {
  permissionEditor,
  permissionSections,
} from "../../../frontend/src/pages/Settings/constants.ts";
import { readImportedHistory } from "../../../frontend/src/utils/spotifyExportFiles.ts";
import {
  searchSettings,
  normalizeSettingsPath,
} from "../../../frontend/src/pages/Settings/settingsSections.ts";

import {
  welcomeArtists,
  insertRelatedArtists,
} from "../../../frontend/src/utils/welcomeArtists.ts";
import { DISCOVERY_FEEDBACK_LIMIT } from "../../../lib/discoveryFeedback.ts";
import {
  mediaKeyAction,
  mediaSessionArtwork,
  mediaSessionPosition,
  MEDIA_SESSION_SEEK_SECONDS,
} from "../../../frontend/src/utils/mediaSession.ts";
import {
  detectDeviceIdentity,
  interpolatePosition,
} from "../../../frontend/src/utils/connectDevice.ts";
import {
  PLAYER_CONNECT_VERSION,
  MAX_CONNECT_MESSAGE_BYTES,
  MAX_CONNECT_QUEUE_ENTRIES,
} from "../../../lib/playerConnect.ts";
import { radioSeedFor } from "../../../frontend/src/utils/audioQueue.ts";
import { createAudioEngine, flacFallback } from "../../../frontend/src/utils/audioEngine.ts";
import {
  normalizeAudioOutputs,
  readSavedAudioOutput,
  writeSavedAudioOutput,
  resolveSelectedOutputLabel,
} from "../../../frontend/src/utils/audioOutput.ts";
import { InfiniteBeats } from "../../../frontend/src/utils/smartRepeat/plan.ts";
import { parseSmartRepeat } from "../../../lib/smartRepeat.ts";
import { account } from "./account.mjs";
globalThis.AurralShared = Object.freeze({
  mediaKeyAction,
  mediaSessionArtwork,
  mediaSessionPosition,
  MEDIA_SESSION_SEEK_SECONDS,
  radioSeedFor,
  createAudioEngine,
  flacFallback,
  normalizeAudioOutputs,
  readSavedAudioOutput,
  writeSavedAudioOutput,
  resolveSelectedOutputLabel,
  InfiniteBeats,
  parseSmartRepeat,
  detectDeviceIdentity,
  interpolatePosition,
  PLAYER_CONNECT_VERSION,
  MAX_CONNECT_MESSAGE_BYTES,
  MAX_CONNECT_QUEUE_ENTRIES,
  account,
  welcomeArtists,
  insertRelatedArtists,
  DISCOVERY_FEEDBACK_LIMIT,
  BUILT_IN_THEMES,
  getThemePalette,
  getThemeSeed,
  normalizeThemeDocument,
  normalizeHexColor,
  normalizeTheme,
  createThemeId,
  createThemePalette,
  tintSeedWithArtwork,
  THEME_SEED_ROLES,
  MAX_CUSTOM_THEMES,
  QUALITY_TIERS,
  QUALITY_PRESETS,
  qualityPresetOf,
  CATALOG_OPTIONS,
  RELEASE_TYPE_OPTIONS,
  EXTRA_TYPE_OPTIONS,
  EDITION_OPTIONS,
  describeMonitoringRules,
  describeDownloadCount,
  permissionEditor,
  permissionSections,
  readImportedHistory,
  searchSettings,
  normalizeSettingsPath,
});
globalThis.artworkAccent = (pixels) => Number.parseInt(pickVividColor(pixels)?.slice(1) || "0", 16);
globalThis.artworkGlow = (pixels) => {
  const tone = hexToOklch(pickVividColor(pixels));
  if (!tone) return 0xa8a598d3c8b0;
  const rgb = (l, c) =>
    Number.parseInt(oklchToHex({ l, c: Math.min(c, tone.c), h: tone.h }).slice(1), 16);
  return rgb(0.6, 0.14) * 16777216 + rgb(0.75, 0.15);
};
globalThis.artworkWash = (pixels) => {
  const color = hexToOklch(pickVividColor(pixels));
  if (!color) return 0x191919;
  const hex = oklchToHex({ ...color, l: Math.min(0.52, Math.max(0.3, color.l)) });
  const rgb = [1, 3, 5].map((i) => Math.round(Number.parseInt(hex.slice(i, i + 2), 16) * 0.38 + 2));
  return rgb[0] * 65536 + rgb[1] * 256 + rgb[2];
};

// AVAudioPlayerNode can queue a whole contiguous run at once. The browser's
// InfiniteBeats implementation still decides exactly where it should branch.
globalThis.beatPlanner = (response, duration) => {
  let plan;
  try {
    plan = parseSmartRepeat(response);
  } catch {
    return null;
  }
  if (!plan?.jumps.length) return null;
  const graph = new InfiniteBeats(plan);
  const beats = graph.beats;
  if (
    beats.some(
      ({ start }, i) => start < 0 || start >= duration || (i > 0 && start <= beats[i - 1].start),
    )
  )
    return null;
  return {
    beats: beats.map((b) => b.start),
    edges: beats.flatMap((b) => b.neighbors.map((n) => [b.start, n.start])),
    run(position) {
      let beat = beats.findLast((b) => b.start <= position);
      while (beat) {
        const next = graph.getNextBeat(beat);
        if (!next) break;
        if (next.which !== beat.which + 1) {
          return [beats[beat.which + 1].start, next.start];
        }
        beat = next;
      }
      return [duration, -1];
    },
  };
};
