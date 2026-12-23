import type { AurralDesktop, DesktopEvents, DesktopInvoke } from "../../lib/desktop.ts";

type Handlers = {
  [K in keyof DesktopInvoke]?: (
    ...args: Parameters<DesktopInvoke[K]>
  ) => ReturnType<DesktopInvoke[K]> | Promise<ReturnType<DesktopInvoke[K]>>;
};

type Listeners = { [K in keyof DesktopEvents]: Set<(payload: DesktopEvents[K]) => void> };

export function fakeDesktop(handlers: Handlers) {
  const listeners: Listeners = {
    "tray:open": new Set(),
    "server:changed": new Set(),
    "update:changed": new Set(),
    "media:command": new Set(),
  };
  const bridge: AurralDesktop = {
    platform: "linux",
    invoke: async (channel, ...args) => {
      const handler = handlers[channel];
      if (!handler) throw new Error(`No fake for ${channel}`);
      return handler(...args);
    },
    send: () => {},
    on: (channel, listener) => {
      listeners[channel].add(listener);
      return () => {
        listeners[channel].delete(listener);
      };
    },
  };
  const emit = <K extends keyof DesktopEvents>(channel: K, payload: DesktopEvents[K]) => {
    for (const listener of listeners[channel]) listener(payload);
  };
  return { bridge, emit };
}
