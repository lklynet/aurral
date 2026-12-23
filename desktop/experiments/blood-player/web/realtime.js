// One WebSocket per window. Transport failures leave browsing and local playback usable.
export function subscribe(getToken, receive) {
  let socket,
    heartbeat,
    timeout,
    retry,
    attempt = 0,
    closed = false;
  const { clearTimeout, clearInterval, setTimeout, setInterval, document } = globalThis;
  function stop() {
    clearTimeout(timeout);
    clearTimeout(retry);
    clearInterval(heartbeat);
    if (socket) {
      socket.onclose = null;
      socket.close();
      socket = null;
      receive({ type: "disconnected" });
    }
  }
  function connect() {
    stop();
    if (closed || !getToken()) return;
    const url = new URL("/ws", globalThis.location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("token", getToken());
    const ws = new WebSocket(url);
    socket = ws;
    ws.onopen = () => {
      if (socket !== ws) return;
      ws.send(JSON.stringify({ type: "subscribe", channels: ["play-queue", "player-connect"] }));
      receive({ type: "connected" });
      if (attempt) receive({ type: "reconnected" });
      attempt = 0;
      heartbeat = setInterval(() => {
        if (ws.readyState !== 1) return;
        ws.send(JSON.stringify({ type: "ping" }));
        timeout = setTimeout(() => ws.close(), 10000);
      }, 30000);
    };
    ws.onmessage = (e) => {
      if (socket !== ws) return;
      clearTimeout(timeout);
      let event;
      try {
        event = JSON.parse(e.data);
      } catch {
        return;
      }
      if (event?.channel === "play-queue" || event?.channel === "player-connect") receive(event);
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      stop();
      if (!closed) retry = setTimeout(connect, Math.min(15000, 1000 * 2 ** attempt++));
    };
  }
  document.addEventListener("visibilitychange", () => {
    if (!closed && document.visibilityState === "visible") receive({ type: "reconnected" });
  });
  globalThis.addEventListener("pagehide", stop);
  globalThis.addEventListener("pageshow", (e) => {
    if (e.persisted) connect();
  });
  connect();
  return {
    connect() {
      closed = false;
      connect();
    },
    close() {
      closed = true;
      stop();
    },
    send(event) {
      if (socket?.readyState === 1) socket.send(JSON.stringify(event));
    },
  };
}
