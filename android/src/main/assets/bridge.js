// Gives the web app the same `globalThis.aurralDesktop` that Aurral Desktop does.
(() => {
  const native = globalThis.aurralNative;
  if (!native || globalThis.aurralDesktop) return;
  const calls = new Map();
  const listeners = new Map();
  let lastId = 0;

  native.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.event) {
      for (const listener of listeners.get(message.event) ?? []) listener(message.payload);
      return;
    }
    const call = calls.get(message.id);
    calls.delete(message.id);
    if (message.error) call?.reject(new Error(message.error));
    else call?.resolve(message.result);
  };

  const post = (id, channel, args) => native.postMessage(JSON.stringify({ id, channel, args }));

  globalThis.aurralDesktop = {
    platform: "android",
    invoke: (channel, ...args) =>
      new Promise((resolve, reject) => {
        const id = ++lastId;
        calls.set(id, { resolve, reject });
        post(id, channel, args);
      }),
    send: (channel, ...args) => post(0, channel, args),
    on: (channel, listener) => {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel).add(listener);
      return () => listeners.get(channel).delete(listener);
    },
  };
  post(0, "bridge:ready", []);
})();
