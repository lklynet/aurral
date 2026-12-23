// System media controls belong to the same queue as the on-screen transport.
// Browser support is per action (Safari can reject individual handlers).
export function playback(audio, receive, headers) {
  const { mediaKeyAction, mediaSessionArtwork, mediaSessionPosition, MEDIA_SESSION_SEEK_SECONDS } =
    globalThis.AurralShared;
  const { navigator, MediaMetadata, document, location } = globalThis;
  const session = navigator.mediaSession;
  const event = (value) => receive(17, value);
  const seek = (seconds) => {
    if (Number.isFinite(seconds))
      event(1000 + Math.min(2147482000, Math.round(Math.max(0, seconds) * 1000)));
  };
  let active = false,
    cover,
    task,
    thumbnail,
    position = 0,
    title = "",
    pageName = document.title;
  const offset = () => (audio.src ? audio.currentTime : position);
  const handlers = {
    play: () => event(2),
    pause: () => event(3),
    nexttrack: () => event(4),
    previoustrack: () => event(5),
    stop: () => event(6),
    seekto: (info) => seek(info.seekTime),
    seekbackward: (info) => seek(offset() - (info.seekOffset || MEDIA_SESSION_SEEK_SECONDS)),
    seekforward: (info) => seek(offset() + (info.seekOffset || MEDIA_SESSION_SEEK_SECONDS)),
  };
  function listen(enabled) {
    if (active === enabled) return;
    active = enabled;
    for (const [key, handler] of Object.entries(handlers)) {
      try {
        session?.setActionHandler(key, enabled ? handler : null);
      } catch {}
    }
  }
  globalThis.addEventListener("keydown", (e) => {
    if (!active || e.defaultPrevented || e.isComposing || e.repeat) return;
    const action = mediaKeyAction(e.key);
    if (action) {
      e.preventDefault();
      if (action === "playpause") event(1);
      else handlers[action]();
      return;
    }
    if (
      e.ctrlKey ||
      e.metaKey ||
      e.altKey ||
      e.target?.closest?.("input,textarea,select,[contenteditable=true],dialog") ||
      document.querySelector("dialog[open]")
    )
      return;
    const key = { m: 9, l: 10, f: 11 }[e.key.toLowerCase()];
    if (key) {
      e.preventDefault();
      event(key);
    }
  });
  function clearArt() {
    task?.abort();
    task = null;
    if (thumbnail) URL.revokeObjectURL(thumbnail);
    thumbnail = null;
  }
  function syncTitle() {
    if (title && document.title !== title) {
      pageName = document.title;
      document.title = title;
    }
  }
  function update([state, elapsed, duration, name, artist, album, art]) {
    const running = state === "true";
    const priorTitle = title;
    title = running ? [name, artist].filter(Boolean).join(" — ") : "";
    if (!title && priorTitle && document.title === priorTitle) document.title = pageName;
    else if (priorTitle && document.title === priorTitle) document.title = title;
    else syncTitle();
    listen(state !== "clear");
    position = Number(elapsed) / 1000;
    if (!session) return;
    try {
      session.playbackState = !active ? "none" : running ? "playing" : "paused";
      const offset = active && mediaSessionPosition(Number(duration) / 1000, position);
      if (offset) session.setPositionState(offset);
      else session.setPositionState();
    } catch {}
    if (!active) {
      clearArt();
      cover = null;
      session.metadata = null;
      return;
    }
    const key = [art, name, artist, album].join("\t");
    if (!MediaMetadata || cover === key) return;
    cover = key;
    clearArt();
    const show = (src) => {
      session.metadata = new MediaMetadata({
        title: name,
        artist,
        album,
        artwork: mediaSessionArtwork(src, location.href),
      });
    };
    show(null);
    if (!Number(art)) return;
    const path = globalThis.AurralPages.art(Number(art));
    if (!path) return;
    // Keep session credentials out of OS-visible artwork URLs.
    task = new AbortController();
    void fetch("/api" + path, { headers, signal: task.signal })
      .then(async (r) => {
        if (!r.ok) return;
        const blob = await r.blob();
        if (cover === key && blob.type.startsWith("image/")) {
          thumbnail = URL.createObjectURL(blob);
          show(thumbnail);
        }
      })
      .catch(() => {});
  }
  return { update, syncTitle };
}
