// Browser audio stays in Aurral's existing engine. All queue decisions and
// playback history are owned by the Blood model, the same as on macOS.
export function renderer(node, getToken, receive) {
  const { createAudioEngine, flacFallback } = globalThis.AurralShared;
  const engine = createAudioEngine(() => node);
  let blocked = false,
    current = 0,
    repeatTimer;
  let leveling = true;
  try {
    leveling = globalThis.localStorage.getItem("aurral.player.leveling") !== "false";
  } catch {}
  engine.setLeveling(leveling);
  const url = (path) =>
    "/api" + path + (path.includes("?") ? "&" : "?") + "token=" + encodeURIComponent(getToken());
  function progress() {
    if (engine.getSnapshot().isPlaying) receive(2, Math.round(engine.getPosition() * 1000));
  }
  node.addEventListener("timeupdate", progress);
  engine.subscribe(() => {
    globalThis.clearInterval(repeatTimer);
    if (engine.getSnapshot().smartRepeat && engine.getSnapshot().isPlaying)
      repeatTimer = globalThis.setInterval(progress, 200);
  });
  function start([path, elapsed, volume, duration, transcode, full, title, artist, album]) {
    if (!globalThis.AurralDevices.mediaPath(path)) {
      receive(3, 0);
      return;
    }
    const sequence = ++current;
    blocked = false;
    engine.setVolume(Number(volume) / 1000);
    const isPreview = /^\/(?:deezer|previews)\//.test(path);
    const params = new URLSearchParams({ artistName: artist, trackName: title, albumName: album });
    if (Number(duration)) params.set("durationMs", duration);
    function load(src, retry = false) {
      engine.load({
        src,
        startAt: Number(elapsed) / 1000,
        duration: Number(duration) / 1000 || 0,
        isPreview,
        canTranscode: transcode === "true",
        fullPreviewSrc:
          full === "true" && isPreview && artist && title ? url("/previews?" + params) : undefined,
        onEnd() {
          if (current === sequence) receive(2, -1);
        },
        onStart() {
          if (current === sequence) receive(19, 0);
        },
        onPlayBlocked() {
          if (current === sequence) {
            blocked = true;
            receive(3, 1);
          }
        },
        async onLoadError(error) {
          const missing =
            isPreview ||
            (!retry &&
              (await fetch(src, {
                method: "HEAD",
                credentials: "same-origin",
                redirect: "manual",
              }).then(
                (r) => r.status === 404,
                () => false,
              )));
          if (sequence !== current) return;
          if (missing) {
            receive(3, 2);
            return;
          }
          const flac = !retry && (error?.code === 3 || error?.code === 4) && flacFallback(src);
          if (flac) {
            load(flac, true);
            return;
          }
          receive(3, 0);
        },
      });
    }
    load(url(path));
  }
  function control([action, number]) {
    const value = Number(number) / 1000;
    if (action === "1") engine.pause();
    if (action === "2") {
      blocked = false;
      engine.play();
    }
    if (action === "3") engine.seek(value);
    if (action === "4") engine.setVolume(value);
    if (action === "5") {
      current++;
      engine.unload();
    }
  }
  return {
    start,
    control,
    engine,
    options([smart, path]) {
      engine.setSmartRepeat(smart === "true");
      if (path && globalThis.AurralDevices.mediaPath(path)) engine.preload(url(path));
      else engine.discardPreload();
    },
    get blocked() {
      return blocked;
    },
    get leveling() {
      return leveling;
    },
    set leveling(enabled) {
      leveling = enabled;
      try {
        globalThis.localStorage.setItem("aurral.player.leveling", String(enabled));
      } catch {}
      engine.setLeveling(enabled);
    },
  };
}
