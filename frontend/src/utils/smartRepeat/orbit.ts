type Point = { x: number; y: number };
export type OrbitCurve = { start: Point; first: Point; second: Point; end: Point };

export function orbitPoint(angle: number, radius: number): Point {
  return { x: radius * Math.cos(angle), y: radius * Math.sin(angle) };
}

function mix(a: Point, b: Point, t: number) {
  return { x: a.x * (1 - t) + b.x * t, y: a.y * (1 - t) + b.y * t };
}

export function orbitCurve(from: number, to: number, radius: number): OrbitCurve {
  const delta = ((to - from + 3 * Math.PI) % (2 * Math.PI)) - Math.PI;
  const span = Math.abs(delta) / Math.PI;
  const middle = orbitPoint(from + delta / 2, radius * (1 - 0.58 * span));
  const bend = Math.sign(delta) * Math.min(0.44, Math.abs(delta) / 3);
  return {
    start: orbitPoint(from, radius),
    first: mix(orbitPoint(from + bend, radius * 0.79), middle, 0.67),
    second: mix(orbitPoint(to - bend * 1.5, radius * 0.66), middle, 0.76),
    end: orbitPoint(to, radius),
  };
}

export function jumpTrail(curve: OrbitCurve, remaining: number, sinceLast = Infinity) {
  if (remaining <= 0) return curve;
  const duration = Math.min(0.36, remaining + sinceLast);
  if (remaining > duration) return null;
  const progress = 1 - remaining / duration;
  const t = progress * progress * (3 - 2 * progress);
  const first = mix(curve.start, curve.first, t);
  const middle = mix(curve.first, curve.second, t);
  const last = mix(curve.second, curve.end, t);
  const second = mix(first, middle, t);
  return { start: curve.start, first, second, end: mix(second, mix(middle, last, t), t) };
}
