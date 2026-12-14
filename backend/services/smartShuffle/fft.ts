type FftTables = {
  half: number;
  bits: number;
  rev: Uint32Array;
  cos: Float64Array;
  sin: Float64Array;
  uCos: Float64Array;
  uSin: Float64Array;
};

const tableCache = new Map<number, FftTables>();

function getTables(size: number): FftTables {
  const cached = tableCache.get(size);
  if (cached) return cached;
  const half = size >>> 1;
  const bits = 31 - Math.clz32(half);
  const rev = new Uint32Array(half);
  for (let i = 0; i < half; i++) {
    let r = 0;
    let v = i;
    for (let b = 0; b < bits; b++) {
      r = (r << 1) | (v & 1);
      v >>>= 1;
    }
    rev[i] = r;
  }
  const cos = new Float64Array(half);
  const sin = new Float64Array(half);
  const uCos = new Float64Array(half);
  const uSin = new Float64Array(half);
  for (let i = 0; i < half; i++) {
    const a = (-2 * Math.PI * i) / half;
    cos[i] = Math.cos(a);
    sin[i] = Math.sin(a);
    const ua = (-2 * Math.PI * i) / size;
    uCos[i] = Math.cos(ua);
    uSin[i] = Math.sin(ua);
  }
  const tables: FftTables = { half, bits, rev, cos, sin, uCos, uSin };
  tableCache.set(size, tables);
  return tables;
}

function stage2(re: Float64Array, im: Float64Array, half: number) {
  for (let i = 0; i < half; i += 2) {
    const r0 = re[i] ?? 0;
    const i0 = im[i] ?? 0;
    const r1 = re[i + 1] ?? 0;
    const i1 = im[i + 1] ?? 0;
    re[i] = r0 + r1;
    im[i] = i0 + i1;
    re[i + 1] = r0 - r1;
    im[i + 1] = i0 - i1;
  }
}

function stage4(re: Float64Array, im: Float64Array, half: number) {
  for (let i = 0; i < half; i += 4) {
    const r0 = re[i] ?? 0;
    const i0 = im[i] ?? 0;
    const r2 = re[i + 2] ?? 0;
    const i2 = im[i + 2] ?? 0;
    re[i] = r0 + r2;
    im[i] = i0 + i2;
    re[i + 2] = r0 - r2;
    im[i + 2] = i0 - i2;

    const r1 = re[i + 1] ?? 0;
    const i1 = im[i + 1] ?? 0;
    const r3 = re[i + 3] ?? 0;
    const i3 = im[i + 3] ?? 0;
    re[i + 1] = r1 + i3;
    im[i + 1] = i1 - r3;
    re[i + 3] = r1 - i3;
    im[i + 3] = i1 + r3;
  }
}

function stage8(re: Float64Array, im: Float64Array, tables: FftTables) {
  const { half, cos, sin } = tables;
  const step = half >>> 3;
  for (let i = 0; i < half; i += 8) {
    for (let k = 0; k < 4; k++) {
      const wr = cos[k * step] ?? 0;
      const wi = sin[k * step] ?? 0;
      const j = i + k;
      const j2 = j + 4;
      const r2 = re[j2] ?? 0;
      const i2 = im[j2] ?? 0;
      const tr = r2 * wr - i2 * wi;
      const ti = r2 * wi + i2 * wr;
      const r0 = re[j] ?? 0;
      const i0 = im[j] ?? 0;
      re[j2] = r0 - tr;
      im[j2] = i0 - ti;
      re[j] = r0 + tr;
      im[j] = i0 + ti;
    }
  }
}

function rotateTwiddle(
  re: Float64Array,
  im: Float64Array,
  cos: Float64Array,
  sin: Float64Array,
  j: number,
  k: number,
) {
  const r = re[j] ?? 0;
  const i = im[j] ?? 0;
  const wr = cos[k] ?? 0;
  const wi = sin[k] ?? 0;
  re[j] = r * wr - i * wi;
  im[j] = r * wi + i * wr;
}

function butterfly4(re: Float64Array, im: Float64Array, j0: number, q: number) {
  const j1 = j0 + q;
  const j2 = j1 + q;
  const j3 = j2 + q;

  const ar = re[j0] ?? 0;
  const ai = im[j0] ?? 0;
  const br = re[j1] ?? 0;
  const bi = im[j1] ?? 0;
  const cr = re[j2] ?? 0;
  const ci = im[j2] ?? 0;
  const dr = re[j3] ?? 0;
  const di = im[j3] ?? 0;

  const t0r = ar + br;
  const t0i = ai + bi;
  const t1r = ar - br;
  const t1i = ai - bi;
  const t2r = cr + dr;
  const t2i = ci + di;
  const t3r = cr - dr;
  const t3i = ci - di;

  re[j0] = t0r + t2r;
  im[j0] = t0i + t2i;
  re[j2] = t0r - t2r;
  im[j2] = t0i - t2i;
  re[j1] = t1r + t3i;
  im[j1] = t1i - t3r;
  re[j3] = t1r - t3i;
  im[j3] = t1i + t3r;
}

function complexFft(re: Float64Array, im: Float64Array, tables: FftTables) {
  const { half, bits, cos, sin } = tables;
  stage2(re, im, half);
  stage4(re, im, half);
  let len = 4;
  if ((bits & 1) === 1 && half >= 8) {
    stage8(re, im, tables);
    len = 8;
  }
  for (; len < half; len <<= 2) {
    const step4 = len << 2;
    const twStep = half / step4;
    for (let i = 0; i < half; i += step4) {
      for (let k = 0; k < len; k++) {
        const j0 = i + k;
        const k1 = k * twStep;
        rotateTwiddle(re, im, cos, sin, j0 + len, k1 << 1);
        rotateTwiddle(re, im, cos, sin, j0 + (len << 1), k1);
        rotateTwiddle(re, im, cos, sin, j0 + len * 3, k1 * 3);
        butterfly4(re, im, j0, len);
      }
    }
  }
}

function unpackPowerPair(
  re: Float64Array,
  im: Float64Array,
  uCos: Float64Array,
  uSin: Float64Array,
  k: number,
  nk: number,
  out: Float32Array,
  bins: number,
) {
  const rk = re[k] ?? 0;
  const ik = im[k] ?? 0;
  const rnk = re[nk] ?? 0;
  const ink = im[nk] ?? 0;
  const er = 0.5 * (rk + rnk);
  const ei = 0.5 * (ik - ink);
  const or = 0.5 * (ik + ink);
  const oi = 0.5 * (rnk - rk);
  const wr = uCos[k] ?? 0;
  const wi = uSin[k] ?? 0;
  const tr = or * wr - oi * wi;
  const ti = or * wi + oi * wr;
  if (k < bins) {
    const xr = er + tr;
    const xi = ei + ti;
    out[k] = xr * xr + xi * xi;
  }
  if (nk < bins && nk !== k) {
    const xnr = er - tr;
    const xni = ei - ti;
    out[nk] = xnr * xnr + xni * xni;
  }
}

export function createRealPowerFft(size: number, bins = (size >>> 1) + 1) {
  const tables = getTables(size);
  const { half, rev, uCos, uSin } = tables;
  const re = new Float64Array(half);
  const im = new Float64Array(half);
  const power = new Float32Array(bins);
  const win = new Float64Array(size);
  for (let i = 0; i < size; i++) {
    win[i] = (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (size - 1))) / size;
  }

  return (signal: Float32Array, start: number) => {
    for (let i = 0; i < half; i++) {
      const idx = (rev[i] ?? 0) << 1;
      re[i] = (signal[start + idx] ?? 0) * (win[idx] ?? 0);
      im[i] = (signal[start + idx + 1] ?? 0) * (win[idx + 1] ?? 0);
    }
    complexFft(re, im, tables);

    const r0 = re[0] ?? 0;
    const i0 = im[0] ?? 0;
    const dc = r0 + i0;
    power[0] = dc * dc;
    if (bins > half) {
      const nyq = r0 - i0;
      power[half] = nyq * nyq;
    }
    const maxK = half >>> 1;
    for (let k = 1; k <= maxK; k++) {
      unpackPowerPair(re, im, uCos, uSin, k, half - k, power, bins);
    }
    return power;
  };
}

function packRealSignal(
  signal: Float64Array,
  length: number,
  rev: Uint32Array,
  re: Float64Array,
  im: Float64Array,
) {
  for (let i = 0; i < rev.length; i++) {
    const idx = (rev[i] ?? 0) << 1;
    re[i] = idx < length ? (signal[idx] ?? 0) : 0;
    im[i] = idx + 1 < length ? (signal[idx + 1] ?? 0) : 0;
  }
}

function unpackSymmetricPair(
  re: Float64Array,
  im: Float64Array,
  uCos: Float64Array,
  uSin: Float64Array,
  k: number,
  nk: number,
  spec: Float64Array,
  size: number,
) {
  const rk = re[k] ?? 0;
  const ik = im[k] ?? 0;
  const rnk = re[nk] ?? 0;
  const ink = im[nk] ?? 0;
  const er = 0.5 * (rk + rnk);
  const ei = 0.5 * (ik - ink);
  const or = 0.5 * (ik + ink);
  const oi = 0.5 * (rnk - rk);
  const wr = uCos[k] ?? 0;
  const wi = uSin[k] ?? 0;
  const tr = or * wr - oi * wi;
  const ti = or * wi + oi * wr;
  const xr = er + tr;
  const xi = ei + ti;
  const p1 = xr * xr + xi * xi;
  spec[k] = p1;
  spec[size - k] = p1;
  if (nk !== k) {
    const xnr = er - tr;
    const xni = ei - ti;
    const p2 = xnr * xnr + xni * xni;
    spec[nk] = p2;
    spec[size - nk] = p2;
  }
}

function unpackUnbiasedAcf(
  re: Float64Array,
  im: Float64Array,
  tables: FftTables,
  length: number,
  size: number,
  maxLag: number,
) {
  const { half, uCos, uSin } = tables;
  const acf = new Float64Array(maxLag + 2);
  const invSize = 1 / size;
  acf[0] = (((re[0] ?? 0) + (im[0] ?? 0)) * invSize) / length;
  for (let k = 1; k <= maxLag; k++) {
    const nk = half - k;
    const er = 0.5 * ((re[k] ?? 0) + (re[nk] ?? 0));
    const or = 0.5 * ((im[k] ?? 0) + (im[nk] ?? 0));
    const oi = 0.5 * ((re[nk] ?? 0) - (re[k] ?? 0));
    const tr = or * (uCos[k] ?? 0) - oi * (uSin[k] ?? 0);
    acf[k] = ((er + tr) * invSize) / (length - k);
  }
  return acf;
}

export function autocorrelate(signal: Float64Array, length: number, maxLag: number) {
  let size = 8;
  while (size < length + maxLag + 1) size <<= 1;
  const tables = getTables(size);
  const { half, rev, uCos, uSin } = tables;
  const re = new Float64Array(half);
  const im = new Float64Array(half);

  packRealSignal(signal, length, rev, re, im);
  complexFft(re, im, tables);

  const spec = new Float64Array(size);
  const r0 = re[0] ?? 0;
  const i0 = im[0] ?? 0;
  const dc = r0 + i0;
  const nyq = r0 - i0;
  spec[0] = dc * dc;
  spec[half] = nyq * nyq;
  const maxK = half >>> 1;
  for (let k = 1; k <= maxK; k++) {
    unpackSymmetricPair(re, im, uCos, uSin, k, half - k, spec, size);
  }

  // Real symmetric power spectrum: IFFT(spec)[k] === Re(FFT(spec)[k]) / size.
  packRealSignal(spec, size, rev, re, im);
  complexFft(re, im, tables);
  return unpackUnbiasedAcf(re, im, tables, length, size, maxLag);
}
