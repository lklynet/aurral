const { document, navigator } = globalThis;
const choices = [
  ["layout", "minimal", "tabbed", "split"],
  ["visualizer", "chill", "beat", "milkdrop", "off"],
  ["orbit", "halo", "orbit", "off"],
];
export function fullscreen(engine, stage, emit, redraw, reduced) {
  const saveKey = (name) => "fullscreen-player:" + name;
  let owns = false,
    active = false,
    running = false,
    menu = false,
    asleep = false,
    wakeLock,
    idleTimer;
  let view,
    style = "",
    renderer,
    scene = 0,
    requested = 0,
    ready = null,
    jumps = 0;
  const saved = choices.map(([name, ...values]) => {
    try {
      return Math.max(0, values.indexOf(globalThis.localStorage.getItem(saveKey(name))));
    } catch {
      return 0;
    }
  });
  const sync = () => {
    const next = engine.getSnapshot().smartRepeat;
    if (view !== next) {
      view = next;
      style = "";
      reportJumps();
      if (active) ensureEffects();
    }
  };
  function reportJumps() {
    const count = view ? 1 + view.getJumps().count : 0;
    if (jumps !== count) {
      jumps = count;
      emit("jumps\t" + count);
    }
  }
  function idle(on) {
    if (on === asleep) return;
    asleep = on;
    document.querySelector("#surface").style.cursor = on ? "none" : "";
    emit("idle\t" + on);
  }
  function wake() {
    globalThis.clearTimeout(idleTimer);
    idle(false);
    if (active && !menu) idleTimer = globalThis.setTimeout(() => idle(true), 3000);
  }
  async function lock() {
    if (!running || !active || document.hidden) {
      const current = wakeLock;
      wakeLock = null;
      await current?.release().catch(() => {});
    } else if (navigator.wakeLock && !wakeLock) {
      try {
        const next = await navigator.wakeLock.request("screen");
        if (!active || !running || wakeLock) {
          await next.release();
          return;
        }
        wakeLock = next;
        next.addEventListener("release", () => {
          if (next === wakeLock) wakeLock = null;
        });
      } catch {}
    }
  }
  function ensureEffects() {
    const key = !active
      ? "off"
      : view
        ? saved[2] === 2
          ? "off"
          : saved[2] === 1 || reduced.matches
            ? "orbit"
            : "halo"
        : saved[1] === 2 && !reduced.matches
          ? "milkdrop"
          : "off";
    if (key === style) return;
    style = key;
    renderer?.close();
    renderer = null;
    const revision = ++requested;
    if (key === "off") return;
    ready ??= import(new URL("./visuals.js", import.meta.url).href);
    void ready
      .then(() => {
        if (revision !== requested) return;
        renderer = globalThis.createEffects({
          canvas: stage,
          report: emit,
          view,
          halo: key === "halo",
          stream: key === "milkdrop" ? engine.capturePlayback() : null,
        });
        redraw();
      })
      .catch(() => {
        if (revision === requested) emit("effect-error");
      });
  }
  function start() {
    emit("screen\t" + saved.join("\t"));
    for (const name of ["pointermove", "pointerdown", "keydown", "wheel"])
      globalThis.addEventListener(
        name,
        () => {
          if (active) wake();
        },
        { passive: true },
      );
    document.addEventListener("visibilitychange", lock);
    document.addEventListener("fullscreenchange", () => {
      if (active && owns && !document.fullscreenElement) emit("exit-screen");
    });
    reduced.addEventListener("change", () => {
      ensureEffects();
      redraw();
    });
    engine.subscribe(sync);
  }
  function change(fields) {
    const previous = active;
    active = fields[0] === "true";
    for (const [i, [name, ...values]] of choices.entries()) {
      const index = Number(fields[i + 1]);
      if (index === saved[i]) continue;
      saved[i] = index;
      try {
        globalThis.localStorage.setItem(saveKey(name), values[index]);
      } catch {}
    }
    running = fields[4] === "true";
    scene = Number(fields[5]);
    menu = fields[7] === "true";
    if (previous !== active) {
      if (active) {
        owns = document.fullscreenEnabled && !document.fullscreenElement;
        if (owns)
          void document.documentElement.requestFullscreen({ navigationUI: "hide" }).catch(() => {
            owns = false;
          });
      } else {
        if (owns && document.fullscreenElement) void document.exitFullscreen().catch(() => {});
        owns = false;
      }
    }
    void lock();
    wake();
    ensureEffects();
    if (Number(fields[8])) void renderer?.select(fields[8] === "1" ? 1 : -1);
  }
  function paint(pulse) {
    reportJumps();
    if (!renderer) return;
    const width = globalThis.innerWidth,
      height = globalThis.innerHeight;
    renderer.paint(
      width,
      height,
      scene,
      engine.getPosition(),
      null,
      pulse,
      running && !reduced.matches,
    );
  }
  return { start, change, paint };
}
