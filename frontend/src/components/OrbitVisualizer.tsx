import { useEffect, useRef, useState } from "react";
import { useAudioQueue } from "../contexts/audioQueueContext.ts";
import { useMediaQuery } from "../hooks/useMediaQuery.ts";
import { formatPlaybackTime } from "../utils/playbackTime.ts";
import { jumpTrail, orbitCurve, orbitPoint, type OrbitCurve } from "../utils/smartRepeat/orbit.ts";
import type { SmartRepeatView } from "../utils/smartRepeat/player.ts";
import type { MilkDrop } from "../utils/milkdrop.ts";
import { PresetControls, useMilkDrop } from "./MilkDropVisualizer.tsx";
import { SmartPlaybackIcon } from "./SmartPlaybackIcon.tsx";

const turn = 2 * Math.PI;
const iris = ["#70ffe1", "#28d4ff", "#646cff", "#b564ff"] as const;
type Jumps = ReturnType<SmartRepeatView["getJumps"]>;

function surface(canvas: HTMLCanvasElement) {
  const scale = Math.min(window.devicePixelRatio, 2);
  canvas.width = Math.round(canvas.clientWidth * scale);
  canvas.height = Math.round(canvas.clientHeight * scale);
  if (!canvas.width || !canvas.height) return null;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.setTransform(scale, 0, 0, scale, canvas.width / 2, canvas.height / 2);
  ctx.lineCap = "round";
  return ctx;
}

function createOrbit(
  base: HTMLCanvasElement,
  overlay: HTMLCanvasElement,
  view: SmartRepeatView,
  halo: MilkDrop | null,
) {
  const map = surface(base);
  const ctx = surface(overlay);
  if (!map || !ctx) return;
  const { beats, duration } = view;
  const width = base.clientWidth;
  const height = base.clientHeight;
  const radius = halo ? Math.min(width, height) * 0.3 : Math.min(width * 0.34, height * 0.39);
  const angle = (time: number) => (turn * time) / duration - Math.PI / 2;
  const point = (time: number, r = radius) => orbitPoint(angle(time), r);
  const curve = (exit: number, enter: number) => orbitCurve(angle(exit), angle(enter), radius);
  const gradient = map.createLinearGradient(-radius, 0, radius, 0);
  iris.forEach((color, i) => gradient.addColorStop(i / (iris.length - 1), color));

  function stroke(context: CanvasRenderingContext2D, { start, first, second, end }: OrbitCurve) {
    context.beginPath();
    context.moveTo(start.x, start.y);
    context.bezierCurveTo(first.x, first.y, second.x, second.y, end.x, end.y);
    context.stroke();
  }

  const links = beats.reduce((sum, beat) => sum + beat.neighbors.length, 0);
  const arrivals = new Map<number, number>();
  map.lineWidth = Math.min(1.5, Math.max(0.75, radius / 125));
  map.globalAlpha = Math.min(0.63, Math.sqrt(45 / Math.max(1, links)));
  for (const beat of beats) {
    for (const { start } of beat.neighbors) {
      const path = curve(beat.start, start);
      const color = Math.round((Math.abs(start - beat.start) / duration) * 16) % iris.length;
      const tint = map.createLinearGradient(path.start.x, path.start.y, path.end.x, path.end.y);
      tint.addColorStop(0, iris[color] ?? iris[0]);
      tint.addColorStop(1, iris[color + 1] ?? iris[0]);
      map.strokeStyle = tint;
      stroke(map, path);
      arrivals.set(start, (arrivals.get(start) ?? 0) + 1);
    }
  }

  map.globalAlpha = 1;
  map.strokeStyle = gradient;
  map.lineWidth = 1.6;
  map.beginPath();
  map.arc(0, 0, radius, 0, turn);
  map.stroke();
  map.lineWidth = Math.max(0.65, Math.min(2.5, (0.48 * turn * radius) / beats.length));
  for (const { start, neighbors } of beats) {
    const connections = neighbors.length + (arrivals.get(start) ?? 0);
    const a = point(start, radius * 1.02);
    const b = orbitPoint(
      angle(start) + 0.018,
      radius * (1.04 + Math.min(0.1, connections * 0.023)),
    );
    map.globalAlpha = Math.min(1, 0.38 + 0.16 * connections);
    map.beginPath();
    map.moveTo(a.x, a.y);
    map.lineTo(b.x, b.y);
    map.stroke();
  }

  const drawHalo = halo && haloPainter(ctx, radius, gradient, halo);
  const size = Math.min(7, Math.max(4, radius / 24));
  const style = getComputedStyle(overlay);
  ctx.font = `600 ${style.fontSize} ${style.fontFamily}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  const label = (time: number) => {
    const text = formatPlaybackTime(time);
    const half = ctx.measureText(text).width / 2;
    const p = point(time, radius * 1.18 + 10);
    p.x += half * Math.cos(angle(time));
    const limit = width / 2 - half - 2;
    ctx.fillStyle = "white";
    const verticalLimit = height / 2 - 9;
    const x = Math.max(-limit, Math.min(limit, p.x));
    const y = Math.max(-verticalLimit, Math.min(verticalLimit, p.y));
    if (halo) {
      ctx.strokeStyle = "black";
      ctx.lineWidth = 4;
      ctx.strokeText(text, x, y);
    }
    ctx.fillText(text, x, y);
  };

  return (position: number, { next, last }: Jumps) => {
    ctx.clearRect(-width / 2, -height / 2, width, height);
    drawHalo?.();
    let mark = position;
    let head = point(position);
    if (next && next.time <= 0.65) {
      const { exit, enter, time } = next;
      const path = curve(exit, enter);
      const { start, end } = path;
      const trail = jumpTrail(path, time, last && -last.time);
      ctx.globalAlpha = Math.min(1, (0.65 - time) * 4);
      ctx.lineWidth = size;
      ctx.strokeStyle = "rgba(0, 0, 0, 0.77)";
      stroke(ctx, path);
      ctx.lineWidth = size * 0.33;
      ctx.strokeStyle = "#87ffef";
      stroke(ctx, path);
      ctx.beginPath();
      ctx.arc(end.x, end.y, size * 0.85, 0, turn);
      ctx.fillStyle = "black";
      ctx.fill();
      ctx.stroke();
      if (radius > 96 && Math.hypot(start.x - end.x, start.y - end.y) > 54) {
        label(exit);
        label(enter);
      }
      if (trail) {
        mark = exit;
        const tint = ctx.createLinearGradient(start.x, start.y, end.x, end.y);
        tint.addColorStop(0, "#4ff5ff");
        tint.addColorStop(1, "white");
        ctx.strokeStyle = tint;
        ctx.lineWidth = size * 0.55;
        stroke(ctx, trail);
        head = trail.end;
      }
    }

    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.arc(0, 0, radius, angle(mark) - 0.15, angle(mark));
    ctx.lineWidth = size * 0.6;
    ctx.strokeStyle = "white";
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(head.x, head.y, size, 0, turn);
    ctx.strokeStyle = "rgba(0, 0, 0, 0.69)";
    ctx.lineWidth = size * 1.25;
    ctx.stroke();
    ctx.fillStyle = "white";
    ctx.fill();
  };
}

function haloPainter(
  ctx: CanvasRenderingContext2D,
  radius: number,
  gradient: CanvasGradient,
  halo: MilkDrop,
) {
  const reach = radius * 1.65;
  const mask = ctx.createRadialGradient(0, 0, radius, 0, 0, reach);
  mask.addColorStop(0, "transparent");
  mask.addColorStop(0.24, "black");
  mask.addColorStop(1, "transparent");
  const bars = Array.from({ length: 256 }, (_, i) => {
    const point = orbitPoint((i * turn) / 256, 1);
    const bin = Math.round(2 ** (8 * Math.abs(point.y)));
    return { ...point, bin };
  });
  return () => {
    ctx.drawImage(halo.canvas, -reach, -reach, reach * 2, reach * 2);
    ctx.globalCompositeOperation = "destination-in";
    ctx.fillStyle = mask;
    ctx.fillRect(-reach, -reach, reach * 2, reach * 2);
    ctx.globalCompositeOperation = "source-over";
    ctx.strokeStyle = gradient;
    ctx.lineWidth = Math.max(1, radius * 0.016);
    ctx.beginPath();
    for (const { x, y, bin } of bars) {
      const level = (halo.spectrum[bin] ?? 0) / 255;
      const outer = radius * (1.19 + 0.27 * level * level);
      ctx.moveTo(x * radius * 1.15, y * radius * 1.15);
      ctx.lineTo(x * outer, y * outer);
    }
    ctx.stroke();
  };
}

export default function OrbitVisualizer({
  view,
  showHalo,
}: {
  view: SmartRepeatView;
  showHalo: boolean;
}) {
  const base = useRef<HTMLCanvasElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const [count, setCount] = useState(0);
  const { getPosition, isPlaying, subscribeSeek } = useAudioQueue();
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const active = useMilkDrop(showHalo && !reduced ? view.output : null);
  const halo = active?.renderer ?? null;

  useEffect(() => {
    const background = base.current;
    const foreground = overlay.current;
    if (!background || !foreground) return;
    let draw: ReturnType<typeof createOrbit>;
    let frame = 0;
    let last = 0;
    let previousCount = -1;
    const paint = () => {
      const jumps = view.getJumps();
      if (jumps.count !== previousCount) {
        previousCount = jumps.count;
        setCount(jumps.count);
      }
      if (animate && draw) halo?.render();
      draw?.(getPosition(), jumps);
    };
    const tick = (now: number) => {
      if (now - last >= 1000 / 30) {
        paint();
        last = now;
      }
      frame = requestAnimationFrame(tick);
    };
    const observer = new ResizeObserver(() => {
      draw = createOrbit(background, foreground, view, halo);
      paint();
    });
    observer.observe(background);
    const animate = isPlaying && !reduced;
    const unsubscribe = animate ? undefined : subscribeSeek(paint);
    if (animate) frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      unsubscribe?.();
      observer.disconnect();
    };
  }, [getPosition, isPlaying, reduced, subscribeSeek, view, halo]);

  return (
    <>
      <div className="fullscreen-player__orbit" aria-hidden="true">
        <canvas ref={base} />
        <canvas ref={overlay} />
      </div>
      {active && <PresetControls active={active} />}
      <div className="fullscreen-player__jumps">
        <SmartPlaybackIcon />
        {count} {count === 1 ? "jump" : "jumps"}
      </div>
    </>
  );
}
