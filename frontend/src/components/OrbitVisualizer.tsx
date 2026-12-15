import { useEffect, useRef, useState } from "react";
import { useAudioQueue } from "../contexts/audioQueueContext.ts";
import { useMediaQuery } from "../hooks/useMediaQuery.ts";
import { formatPlaybackTime } from "../utils/playbackTime.ts";
import type { SmartRepeatView } from "../utils/smartRepeat/player.ts";
import { SmartPlaybackIcon, smartPlaybackColors } from "./SmartPlaybackIcon.tsx";

const turn = 2 * Math.PI;
const bend = 0.39;
const travelTime = 0.36;
type Jumps = ReturnType<SmartRepeatView["getJumps"]>;
type Point = { x: number; y: number };

function surface(canvas: HTMLCanvasElement) {
  const scale = Math.min(window.devicePixelRatio, 2);
  canvas.width = Math.round(canvas.clientWidth * scale);
  canvas.height = Math.round(canvas.clientHeight * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.setTransform(scale, 0, 0, scale, canvas.width / 2, canvas.height / 2);
  ctx.globalCompositeOperation = "lighter";
  return ctx;
}

function createOrbit(base: HTMLCanvasElement, overlay: HTMLCanvasElement, view: SmartRepeatView) {
  const map = surface(base);
  const ctx = surface(overlay);
  if (!map || !ctx || !base.width || !base.height) return;
  const { beats, duration } = view;
  const width = base.clientWidth;
  const height = base.clientHeight;
  const radius = Math.min(width * 0.34, height * 0.39);
  const angle = (time: number) => (turn * time) / duration - Math.PI / 2;
  const point = (time: number, r = radius) => ({
    x: r * Math.cos(angle(time)),
    y: r * Math.sin(angle(time)),
  });
  const gradient = map.createLinearGradient(-radius, 0, radius, 0);
  for (const [offset, color] of smartPlaybackColors) gradient.addColorStop(offset, color);

  function path(a: Point, b: Point) {
    const line = new Path2D();
    line.moveTo(a.x, a.y);
    line.bezierCurveTo(a.x * bend, a.y * bend, b.x * bend, b.y * bend, b.x, b.y);
    return line;
  }

  const links = beats.reduce((sum, beat) => sum + beat.neighbors.length, 0);
  const arrivals = new Map<number, number>();
  map.strokeStyle = gradient;
  map.fillStyle = gradient;
  map.lineWidth = Math.min(1, radius / 210);
  map.globalAlpha = Math.min(0.36, 90 / Math.max(1, links));
  for (const beat of beats) {
    const from = point(beat.start);
    for (const { start } of beat.neighbors) {
      map.stroke(path(from, point(start)));
      arrivals.set(start, (arrivals.get(start) ?? 0) + 1);
    }
  }
  map.globalAlpha = 0.95;
  map.lineWidth = 1.25;
  map.beginPath();
  map.arc(0, 0, radius, 0, turn);
  map.stroke();
  map.lineWidth = Math.max(0.65, Math.min(2.5, (0.55 * turn * radius) / beats.length));
  beats.forEach(({ start, neighbors }, i) => {
    const a = point(start, radius * 1.025);
    const incoming = arrivals.get(start) ?? 0;
    const length = Math.min(0.14, neighbors.length * 0.012 + Math.sqrt(incoming) * 0.022);
    const b = point(start, radius * (1.045 + length));
    map.globalAlpha = neighbors.length ? 0.94 : 0.52;
    map.beginPath();
    map.moveTo(a.x, a.y);
    map.lineTo(b.x, b.y);
    map.stroke();
    if (incoming) {
      const spark = point(start, radius * (1.07 + length + (i % 7) * 0.006));
      map.fillRect(spark.x, spark.y, 1.2, 1.2);
    }
    if (i % 4 === 0) {
      const dot = point(start, radius * 0.97);
      map.fillRect(dot.x - 1, dot.y - 1, 2, 2);
    }
  });

  const size = Math.min(6, Math.max(3, radius / 48));
  const style = getComputedStyle(overlay);
  ctx.font = `600 ${style.fontSize} ${style.fontFamily}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  const light = (p: Point, r: number, opacity: number) => {
    ctx.fillStyle = gradient;
    for (const [factor, strength] of [
      [5, 0.06],
      [3, 0.16],
      [1.7, 0.36],
      [1, 1],
    ] as const) {
      ctx.globalAlpha = opacity * strength;
      ctx.beginPath();
      ctx.arc(p.x, p.y, r * factor, 0, turn);
      ctx.fill();
    }
    ctx.fillStyle = "white";
    ctx.fill();
  };

  const label = (time: number) => {
    const text = formatPlaybackTime(time);
    const half = ctx.measureText(text).width / 2;
    const p = point(time, radius * 1.18 + 10);
    p.x += half * Math.cos(angle(time));
    const limit = width / 2 - half - 2;
    ctx.fillStyle = "white";
    const verticalLimit = height / 2 - 9;
    ctx.fillText(
      text,
      Math.max(-limit, Math.min(limit, p.x)),
      Math.max(-verticalLimit, Math.min(verticalLimit, p.y)),
    );
  };

  const drawJump = ({ exit, enter, time }: NonNullable<Jumps["last"]>) => {
    const a = point(exit);
    const b = point(enter);
    const line = path(a, b);
    const opacity = Math.min(1, (0.65 - time) * 3, (0.85 + time) * 2);
    ctx.strokeStyle = gradient;
    for (const thickness of [4, 2, 1]) {
      ctx.globalAlpha = opacity / (thickness * thickness);
      ctx.lineWidth = thickness * size * 0.55;
      ctx.stroke(line);
    }
    ctx.strokeStyle = "white";
    ctx.lineWidth = size * 0.28;
    ctx.stroke(line);
    light(a, size * 0.75, opacity);
    light(b, size, opacity);
    const progress = 1 + time / travelTime;
    for (let i = 0; i < 36; i++) {
      const t = progress - i / 80;
      if (t < 0 || t > 1) continue;
      const u = 1 - t;
      const from = u * u * (u + 3 * t * bend);
      const to = t * t * (t + 3 * u * bend);
      const x = a.x * from + b.x * to;
      const y = a.y * from + b.y * to;
      if (!i) light({ x, y }, size, opacity);
      else {
        ctx.globalAlpha = opacity * (1 - i / 36);
        ctx.fillStyle = "white";
        ctx.fillRect(x + Math.sin(i * 31) * i * 0.24, y + Math.cos(i * 17) * i * 0.24, 1.6, 1.6);
      }
    }
    ctx.globalAlpha = opacity;
    if (radius > 96 && Math.hypot(a.x - b.x, a.y - b.y) > 54) {
      label(exit);
      label(enter);
    }
  };

  return (position: number, { last, next }: Jumps) => {
    ctx.clearRect(-width / 2, -height / 2, width, height);
    const upcoming = beats.find((beat) => beat.start > position && beat.neighbors.length);
    if (upcoming && upcoming.start - position < 1.5) {
      const strength = 1 - (upcoming.start - position) / 1.5;
      ctx.strokeStyle = gradient;
      ctx.lineWidth = 1.25;
      for (const neighbor of upcoming.neighbors) {
        const dest = point(neighbor.start);
        ctx.globalAlpha = strength * 0.85;
        ctx.stroke(path(point(upcoming.start), dest));
        light(dest, size * 0.6, strength * 0.7);
      }
    }
    if (next && next.time < travelTime) drawJump(next);
    else if (last && last.time > -0.85) drawJump(last);
    else if (next && next.time < 0.65) drawJump(next);
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.arc(0, 0, radius, angle(position) - 0.09, angle(position));
    ctx.lineWidth = size * 0.65;
    ctx.strokeStyle = "white";
    ctx.stroke();
    light(point(position), size * 1.15, 1);
  };
}

export default function OrbitVisualizer({ view }: { view: SmartRepeatView }) {
  const base = useRef<HTMLCanvasElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const [count, setCount] = useState(0);
  const { getPosition, isPlaying, subscribeSeek } = useAudioQueue();
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");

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
      draw = createOrbit(background, foreground, view);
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
  }, [getPosition, isPlaying, reduced, subscribeSeek, view]);

  return (
    <>
      <div className="fullscreen-player__orbit" aria-hidden="true">
        <canvas ref={base} />
        <canvas ref={overlay} />
      </div>
      <div className="fullscreen-player__jumps">
        <SmartPlaybackIcon mode="repeat" />
        {count} {count === 1 ? "jump" : "jumps"}
      </div>
    </>
  );
}
