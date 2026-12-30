import type { MediaCommand, NowPlaying } from "./desktop.ts";

/** What an installed app gives the player, on a computer or a TV. */
export type NativePlayer = {
  send: (channel: "nowPlaying:set", nowPlaying: NowPlaying) => void;
  on: (channel: "media:command", listener: (command: MediaCommand) => void) => () => void;
};

/** `window.aurralTv` in the Android TV app. tv/src/main/assets/bridge.js provides it. */
export type AurralTv = NativePlayer & { deviceName: string; tunnelPort: number };

const IP_ADDRESS = /^(\d+(\.\d+){3}|\[.+\])$/;

/**
 * Where images and audio of a server come from. WebView blocks both when they come over http from
 * a bare IP address, so the app passes those on itself. LanTunnel.kt takes the name apart again.
 */
export function mediaAddress(address: string, tunnelPort: number) {
  const { protocol, hostname, port, pathname } = new URL(address);
  if (protocol !== "http:" || !IP_ADDRESS.test(hostname) || hostname.startsWith("127.")) {
    return address;
  }
  const label = `${hostname.replace(/[[\]]/g, "").replace(/[.:]/g, "-")}-${port || 80}`;
  return `http://${label}.localhost:${tunnelPort}${pathname.replace(/\/$/, "")}`;
}
