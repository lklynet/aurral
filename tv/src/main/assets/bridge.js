// Gives the web app `globalThis.aurralTv`. The contract is AurralTv in lib/tv.ts.
(() => {
  const native = globalThis.aurralNative;
  if (!native || globalThis.aurralTv) return;
  const listeners = new Set();
  native.onmessage = ({ data }) => {
    for (const listener of listeners) listener(data);
  };
  const send = (channel, payload) => native.postMessage(JSON.stringify({ channel, payload }));

  globalThis.aurralTv = {
    ...globalThis.aurralDevice,
    send,
    // Media commands are the only thing the app says.
    on: (_channel, listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  // WebView leaves this out, and the full-screen player uses it to keep the screen on.
  if (!("wakeLock" in navigator)) {
    const request = async () => {
      send("screen:keepOn", true);
      const lock = {
        released: false,
        release: async () => {
          lock.released = true;
          send("screen:keepOn", false);
        },
      };
      return lock;
    };
    Object.defineProperty(navigator, "wakeLock", { value: { request } });
  }

  send("bridge:ready", null);
})();
