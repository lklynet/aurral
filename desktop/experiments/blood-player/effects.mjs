import { createMilkDrop } from "../../../frontend/src/utils/milkdrop.ts";
import { createOrbit } from "../../../frontend/src/components/OrbitVisualizer.tsx";

// A rendering surface only. Receives normalized pulses or an audio tap and
// graph positions. No server URL, session or network transport is available.
globalThis.createEffects = ({ canvas, report, view, halo, stream }) => {
  let renderer,
    context,
    draw,
    geometry = "",
    closed = false,
    bassOnly = true;
  const { document, AudioContext } = globalThis;
  const ctx = canvas.getContext("2d");
  const layers = [];
  const abort = new AbortController();
  function layer() {
    const node = document.createElement("canvas");
    node.style.cssText =
      "position:fixed;z-index:-10;visibility:hidden;pointer-events:none;font:14px Jakarta, sans-serif";
    layers.push(node);
    document.body.appendChild(node);
    return node;
  }
  const base = view ? layer() : null,
    overlay = view ? layer() : null;
  if (!view || halo) {
    try {
      const source = view?.output ?? (context = new AudioContext());
      renderer = createMilkDrop(
        source,
        (name) => {
          if (closed) return;
          const title = name.split(" - ").at(-1)?.split(" [")[0]?.trim() || name;
          report("preset\t" + title.charAt(0).toUpperCase() + title.slice(1));
        },
        () => {
          if (!closed) report("effect-error");
        },
      );
      void renderer.select(0);
      if (stream)
        void renderer.listen(stream, abort.signal).then((live) => {
          bassOnly = !live;
        });
    } catch {
      if (!view) report("effect-error");
    }
  }
  function paint(width, height, scene, position, jumps, bass, animate) {
    if (closed) return;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    ctx.clearRect(0, 0, width, height);
    if (!view) {
      if (!renderer) return;
      renderer.resize(width, height);
      if (animate) renderer.render(bassOnly ? bass : undefined);
      ctx.globalAlpha = scene ? 0.35 : 0.72;
      ctx.drawImage(renderer.canvas, 0, 0, width, height);
      ctx.globalAlpha = 1;
      if (!scene) {
        const mask = ctx.createLinearGradient(0, 0, 0, height);
        for (const [p, c] of [
          [0, "#0005"],
          [0.2, "#000"],
          [0.65, "#000"],
          [1, "#0003"],
        ])
          mask.addColorStop(p, c);
        ctx.globalCompositeOperation = "destination-in";
        ctx.fillStyle = mask;
        ctx.fillRect(0, 0, width, height);
        ctx.globalCompositeOperation = "source-over";
      }
      return;
    }
    const side = Math.max(160, Math.min(height - 326, width * (scene === 2 ? 0.3 : 0.41)));
    const inset = Math.min(64, width * 0.04);
    const w = scene ? side : Math.min(width, (height - inset - 56) * 1.3);
    const h = scene ? side : Math.min(height - inset - 56, width * 0.9);
    const x = scene === 1 ? width * 0.04 : (width - w) / 2;
    const y = scene ? (height + 32 - side - 214) / 2 : (height - inset - 56 - h) / 2;
    const key = [width, height, scene].join("/");
    if (key !== geometry) {
      geometry = key;
      for (const layer of layers) {
        layer.style.width = w + "px";
        layer.style.height = h + "px";
      }
      renderer?.resize(w, h);
      draw = createOrbit(base, overlay, view, renderer || null);
    }
    if (renderer && animate) renderer.render(view.output ? undefined : bass);
    draw?.(position, jumps || view.getJumps());
    ctx.drawImage(base, x, y, w, h);
    ctx.drawImage(overlay, x, y, w, h);
  }
  return {
    paint,
    select: (delta) => renderer?.select(delta),
    close() {
      closed = true;
      abort.abort();
      renderer?.dispose();
      for (const layer of layers) layer.remove();
      void context?.close().catch(() => {});
    },
  };
};
