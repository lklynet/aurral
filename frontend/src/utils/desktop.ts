import {
  DESKTOP_SERVER_ADDRESS,
  type AurralDesktop,
  type LocalServerState,
} from "../../../lib/desktop.ts";
import type { AurralTv, NativePlayer } from "../../../lib/tv.ts";
import { HOSTED, activeServer, saveServer } from "./server.ts";

declare global {
  interface Window {
    aurralDesktop?: AurralDesktop;
    aurralTv?: AurralTv;
  }
}

export const desktop = HOSTED ? (window.aurralDesktop ?? null) : null;

export const tv = HOSTED ? (window.aurralTv ?? null) : null;

/** The installed app around this page, whichever one it is. */
export const nativeApp: NativePlayer | null = desktop ?? tv;

export const onThisComputer = desktop !== null && activeServer?.address === DESKTOP_SERVER_ADDRESS;

export const openThisComputer = () => {
  saveServer({ address: DESKTOP_SERVER_ADDRESS, token: "", username: "" });
  window.location.assign("/");
};

export const whenLocalServerSettles = async (
  bridge: AurralDesktop,
  channel: "server:start" | "server:state",
) => {
  let unsubscribe = () => {};
  const settled = new Promise<LocalServerState>((resolve) => {
    unsubscribe = bridge.on("server:changed", (state) => {
      if (state.status !== "starting") resolve(state);
    });
  });
  const state = await bridge.invoke(channel);
  const result = state.status === "starting" ? await settled : state;
  unsubscribe();
  return result;
};

export const localServerFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const method = request.method === "POST" || request.method === "DELETE" ? request.method : "GET";
  const response = await desktop?.invoke("server:request", {
    url: request.url,
    method,
    headers: Object.fromEntries(request.headers),
    body: method === "POST" ? await request.text() : null,
  });
  if (!response) throw new TypeError("Couldn't reach Aurral on this computer");
  return new Response(response.body, {
    status: response.status,
    headers: { "content-type": response.contentType },
  });
};
