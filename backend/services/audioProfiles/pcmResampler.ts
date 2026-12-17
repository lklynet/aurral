const f32 = (a: Float32Array, i: number) => a[i] ?? 0;
const i32 = (a: Int32Array, i: number) => a[i] ?? 0;
const i16 = (a: Int16Array, i: number) => a[i] ?? 0;

export const ANALYSIS_RATE = 16_000;

export class PcmSink {
  readonly mono: Float32Array;
  readonly sideBlocks: Float32Array;
  readonly pad: number;
  readonly maxSamples: number;
  private targetSamples = 0;
  private readonly tail: Float32Array;
  private saved = 0;
  outIdx = 0;
  blockIdx = 0;
  private srcPos = 0;
  private sideAcc = 0;
  private sideCnt = 0;
  private prevM = 0;
  private prevS = 0;
  private hasPrev = false;

  constructor(mono: Float32Array, sideBlocks: Float32Array, pad: number, maxSamples: number) {
    this.mono = mono;
    this.sideBlocks = sideBlocks;
    this.pad = pad;
    this.tail = new Float32Array(pad);
    this.maxSamples = maxSamples;
  }

  reset(targetSamples: number) {
    this.targetSamples = Math.min(targetSamples, this.maxSamples);
    this.saved = 0;
    this.outIdx = 0;
    this.blockIdx = 0;
    this.srcPos = 0;
    this.sideAcc = 0;
    this.sideCnt = 0;
    this.prevM = 0;
    this.prevS = 0;
    this.hasPrev = false;
  }

  setTarget(targetSamples: number) {
    if (this.saved) {
      this.mono.set(this.tail.subarray(0, this.saved), this.pad + this.targetSamples);
      this.saved = 0;
    }
    this.targetSamples = Math.min(targetSamples, this.maxSamples);
  }

  done() {
    return this.outIdx >= this.targetSamples;
  }

  snapshot() {
    const samples = Math.min(this.outIdx, this.targetSamples);
    const end = this.pad + samples;
    // Decoders consume whole chunks. Keep their overflow across the FFT's zero padding.
    if (this.outIdx > samples && !this.saved) {
      this.saved = Math.min(this.pad, this.outIdx - samples);
      this.tail.set(this.mono.subarray(end, end + this.saved));
    }
    if (this.sideCnt > 0) this.sideBlocks[this.blockIdx] = this.sideAcc;
    this.mono.fill(0, 0, this.pad);
    this.mono.fill(0, end, end + this.pad);
    return { samples, blocks: Math.ceil(samples / 32) };
  }

  private emit(m: number, s: number) {
    this.mono[this.pad + this.outIdx++] = m;
    this.sideAcc += s * s;
    if (++this.sideCnt === 32) {
      this.sideBlocks[this.blockIdx++] = this.sideAcc;
      this.sideAcc = 0;
      this.sideCnt = 0;
    }
  }

  pushMonoSide16k(left: Float32Array, right: Float32Array | null, len: number) {
    const take = Math.min(len, this.maxSamples - this.outIdx);
    if (take <= 0) return;
    const mono = this.mono;
    const sideBlocks = this.sideBlocks;
    const pad = this.pad;
    let out = this.outIdx;
    let bIdx = this.blockIdx;
    let acc = this.sideAcc;
    let cnt = this.sideCnt;
    if (right) {
      for (let i = 0; i < take; i++) {
        const l = left[i] ?? 0;
        const r = right[i] ?? 0;
        mono[pad + out++] = (l + r) * 0.5;
        const d = (l - r) * 0.5;
        acc += d * d;
        if (++cnt === 32) {
          sideBlocks[bIdx++] = acc;
          acc = 0;
          cnt = 0;
        }
      }
    } else {
      for (let i = 0; i < take; i++) {
        mono[pad + out++] = left[i] ?? 0;
        if (++cnt === 32) {
          sideBlocks[bIdx++] = 0;
          cnt = 0;
        }
      }
    }
    this.outIdx = out;
    this.blockIdx = bIdx;
    this.sideAcc = acc;
    this.sideCnt = cnt;
  }

  pushPlanarFloat(left: Float32Array, right: Float32Array | null, len: number, sampleRate: number) {
    if (len <= 0 || this.outIdx >= this.maxSamples) return;
    if (sampleRate === ANALYSIS_RATE) {
      this.pushMonoSide16k(left, right, len);
      return;
    }
    if (sampleRate === 48_000) {
      this.pushPlanar3to1(left, right, len);
      return;
    }
    if (sampleRate === 44_100) {
      this.pushPlanar44k(left, right, len);
      return;
    }
    if (sampleRate > ANALYSIS_RATE) {
      this.pushPlanarDown(left, right, len, sampleRate / ANALYSIS_RATE);
      return;
    }
    this.pushPlanarUp(left, right, len, sampleRate / ANALYSIS_RATE);
  }

  private pushPlanar3to1(left: Float32Array, right: Float32Array | null, len: number) {
    const mono = this.mono;
    const sideBlocks = this.sideBlocks;
    const pad = this.pad;
    let out = this.outIdx;
    const target = this.maxSamples;
    let bIdx = this.blockIdx;
    let acc = this.sideAcc;
    let cnt = this.sideCnt;
    const inv6 = 1 / 6;
    const inv3 = 1 / 3;
    let pos = this.srcPos | 0;
    while (pos + 3 <= len && out < target) {
      const l = (left[pos] ?? 0) + (left[pos + 1] ?? 0) + (left[pos + 2] ?? 0);
      if (right) {
        const r = (right[pos] ?? 0) + (right[pos + 1] ?? 0) + (right[pos + 2] ?? 0);
        mono[pad + out++] = (l + r) * inv6;
        const d = (l - r) * inv6;
        acc += d * d;
      } else {
        mono[pad + out++] = l * inv3;
      }
      if (++cnt === 32) {
        sideBlocks[bIdx++] = acc;
        acc = 0;
        cnt = 0;
      }
      pos += 3;
    }
    this.outIdx = out;
    this.blockIdx = bIdx;
    this.sideAcc = acc;
    this.sideCnt = cnt;
    this.srcPos = Math.max(0, pos - len);
  }

  private pushPlanar44k(left: Float32Array, right: Float32Array | null, len: number) {
    if (right) this.pushPlanar44kStereo(left, right, len);
    else this.pushPlanar44kMono(left, len);
  }

  private pushPlanar44kStereo(left: Float32Array, right: Float32Array, len: number) {
    const mono = this.mono;
    const sideBlocks = this.sideBlocks;
    const pad = this.pad;
    let out = this.outIdx;
    const target = this.maxSamples;
    let bIdx = this.blockIdx;
    let acc = this.sideAcc;
    let cnt = this.sideCnt;
    let pos = this.srcPos;
    const step = 44_100 / ANALYSIS_RATE;
    const inv4 = 0.25;
    const inv6 = 1 / 6;
    while (pos + step <= len && out < target) {
      const i0 = pos | 0;
      const i1 = (pos + step) | 0;
      let lSum = f32(left, i0) + f32(left, i0 + 1);
      let rSum = f32(right, i0) + f32(right, i0 + 1);
      let inv = inv4;
      if (i1 - i0 === 3) {
        lSum += f32(left, i0 + 2);
        rSum += f32(right, i0 + 2);
        inv = inv6;
      }
      mono[pad + out++] = (lSum + rSum) * inv;
      const d = (lSum - rSum) * inv;
      acc += d * d;
      if (++cnt === 32) {
        sideBlocks[bIdx++] = acc;
        acc = 0;
        cnt = 0;
      }
      pos += step;
    }
    this.outIdx = out;
    this.blockIdx = bIdx;
    this.sideAcc = acc;
    this.sideCnt = cnt;
    this.srcPos = Math.max(0, pos - len);
  }

  private pushPlanar44kMono(left: Float32Array, len: number) {
    const mono = this.mono;
    const sideBlocks = this.sideBlocks;
    const pad = this.pad;
    let out = this.outIdx;
    const target = this.maxSamples;
    let bIdx = this.blockIdx;
    let cnt = this.sideCnt;
    let pos = this.srcPos;
    const step = 44_100 / ANALYSIS_RATE;
    const inv3 = 1 / 3;
    while (pos + step <= len && out < target) {
      const i0 = pos | 0;
      const i1 = (pos + step) | 0;
      const sum = f32(left, i0) + f32(left, i0 + 1);
      mono[pad + out++] = i1 - i0 === 3 ? (sum + f32(left, i0 + 2)) * inv3 : sum * 0.5;
      if (++cnt === 32) {
        sideBlocks[bIdx++] = 0;
        cnt = 0;
      }
      pos += step;
    }
    this.outIdx = out;
    this.blockIdx = bIdx;
    this.sideCnt = cnt;
    this.srcPos = Math.max(0, pos - len);
  }

  private pushPlanarDown(
    left: Float32Array,
    right: Float32Array | null,
    len: number,
    step: number,
  ) {
    const mono = this.mono;
    const sideBlocks = this.sideBlocks;
    const pad = this.pad;
    let out = this.outIdx;
    const target = this.maxSamples;
    let bIdx = this.blockIdx;
    let acc = this.sideAcc;
    let cnt = this.sideCnt;
    let pos = this.srcPos;
    while (pos + step <= len && out < target) {
      const i0 = pos | 0;
      const i1 = (pos + step) | 0;
      const count = i1 - i0;
      let lSum = 0;
      let rSum = 0;
      for (let k = i0; k < i1; k++) {
        lSum += left[k] ?? 0;
        if (right) rSum += right[k] ?? 0;
      }
      if (right) {
        const inv = 0.5 / count;
        mono[pad + out++] = (lSum + rSum) * inv;
        const d = (lSum - rSum) * inv;
        acc += d * d;
      } else {
        mono[pad + out++] = lSum / count;
      }
      if (++cnt === 32) {
        sideBlocks[bIdx++] = acc;
        acc = 0;
        cnt = 0;
      }
      pos += step;
    }
    this.outIdx = out;
    this.blockIdx = bIdx;
    this.sideAcc = acc;
    this.sideCnt = cnt;
    this.srcPos = Math.max(0, pos - len);
  }

  private pushPlanarUp(left: Float32Array, right: Float32Array | null, len: number, step: number) {
    let pos = this.srcPos;
    while (pos < len - 1 && this.outIdx < this.maxSamples) {
      const i0 = pos < 0 ? -1 : pos | 0;
      const frac = pos - i0;
      const m0 = this.sampleMono(left, right, i0);
      const m1 = this.sampleMono(left, right, i0 + 1);
      const s0 = right ? this.sampleSide(left, right, i0) : 0;
      const s1 = right ? this.sampleSide(left, right, i0 + 1) : 0;
      this.emit(m0 + (m1 - m0) * frac, s0 + (s1 - s0) * frac);
      pos += step;
    }
    const last = len - 1;
    this.prevM = this.sampleMono(left, right, last);
    this.prevS = right ? this.sampleSide(left, right, last) : 0;
    this.hasPrev = true;
    this.srcPos = pos - len;
  }

  private sampleMono(left: Float32Array, right: Float32Array | null, idx: number) {
    if (idx < 0) return this.hasPrev ? this.prevM : 0;
    const l = left[idx] ?? 0;
    return right ? (l + (right[idx] ?? 0)) * 0.5 : l;
  }

  private sampleSide(left: Float32Array, right: Float32Array, idx: number) {
    if (idx < 0) return this.hasPrev ? this.prevS : 0;
    return ((left[idx] ?? 0) - (right[idx] ?? 0)) * 0.5;
  }

  pushFlacBlock(
    mid: Int32Array,
    side: Int32Array | null,
    len: number,
    sampleRate: number,
    midScale: number,
    sideScale: number,
  ) {
    if (len <= 0 || this.outIdx >= this.maxSamples) return;
    if (sampleRate === ANALYSIS_RATE) {
      this.pushFlac1to1(mid, side, len, midScale, sideScale);
      return;
    }
    if (sampleRate === 48_000) {
      this.pushFlac3to1(mid, side, len, midScale, sideScale);
      return;
    }
    if (sampleRate === 44_100) {
      this.pushFlac44k(mid, side, len, midScale, sideScale);
      return;
    }
    if (sampleRate > ANALYSIS_RATE) {
      this.pushFlacDown(mid, side, len, sampleRate / ANALYSIS_RATE, midScale, sideScale);
      return;
    }
    this.pushFlacUp(mid, side, len, sampleRate / ANALYSIS_RATE, midScale, sideScale);
  }

  private pushFlac1to1(
    mid: Int32Array,
    side: Int32Array | null,
    len: number,
    midScale: number,
    sideScale: number,
  ) {
    const take = Math.min(len, this.maxSamples - this.outIdx);
    for (let i = 0; i < take; i++) {
      this.emit((mid[i] ?? 0) * midScale, side ? (side[i] ?? 0) * sideScale : 0);
    }
  }

  private pushFlac3to1(
    mid: Int32Array,
    side: Int32Array | null,
    len: number,
    midScale: number,
    sideScale: number,
  ) {
    const ms = midScale / 3;
    const ss = sideScale / 3;
    let pos = this.srcPos | 0;
    while (pos + 3 <= len && this.outIdx < this.maxSamples) {
      const m = ((mid[pos] ?? 0) + (mid[pos + 1] ?? 0) + (mid[pos + 2] ?? 0)) * ms;
      const s = side ? ((side[pos] ?? 0) + (side[pos + 1] ?? 0) + (side[pos + 2] ?? 0)) * ss : 0;
      this.emit(m, s);
      pos += 3;
    }
    this.srcPos = Math.max(0, pos - len);
  }

  private pushFlac44k(
    mid: Int32Array,
    side: Int32Array | null,
    len: number,
    midScale: number,
    sideScale: number,
  ) {
    if (side) this.pushFlac44kStereo(mid, side, len, midScale, sideScale);
    else this.pushFlac44kMono(mid, len, midScale);
  }

  private pushFlac44kStereo(
    mid: Int32Array,
    side: Int32Array,
    len: number,
    midScale: number,
    sideScale: number,
  ) {
    const mono = this.mono;
    const sideBlocks = this.sideBlocks;
    const pad = this.pad;
    let out = this.outIdx;
    const target = this.maxSamples;
    let bIdx = this.blockIdx;
    let acc = this.sideAcc;
    let cnt = this.sideCnt;
    let pos = this.srcPos;
    const step = 44_100 / ANALYSIS_RATE;
    const m2 = midScale * 0.5;
    const m3 = midScale / 3;
    const s2 = sideScale * 0.5;
    const s3 = sideScale / 3;
    while (pos + step <= len && out < target) {
      const i0 = pos | 0;
      const i1 = (pos + step) | 0;
      let mSum = i32(mid, i0) + i32(mid, i0 + 1);
      let sSum = i32(side, i0) + i32(side, i0 + 1);
      if (i1 - i0 === 3) {
        mSum += i32(mid, i0 + 2);
        sSum += i32(side, i0 + 2);
        mono[pad + out++] = mSum * m3;
        const d = sSum * s3;
        acc += d * d;
      } else {
        mono[pad + out++] = mSum * m2;
        const d = sSum * s2;
        acc += d * d;
      }
      if (++cnt === 32) {
        sideBlocks[bIdx++] = acc;
        acc = 0;
        cnt = 0;
      }
      pos += step;
    }
    this.outIdx = out;
    this.blockIdx = bIdx;
    this.sideAcc = acc;
    this.sideCnt = cnt;
    this.srcPos = Math.max(0, pos - len);
  }

  private pushFlac44kMono(mid: Int32Array, len: number, midScale: number) {
    const mono = this.mono;
    const sideBlocks = this.sideBlocks;
    const pad = this.pad;
    let out = this.outIdx;
    const target = this.maxSamples;
    let bIdx = this.blockIdx;
    let cnt = this.sideCnt;
    let pos = this.srcPos;
    const step = 44_100 / ANALYSIS_RATE;
    const m2 = midScale * 0.5;
    const m3 = midScale / 3;
    while (pos + step <= len && out < target) {
      const i0 = pos | 0;
      const i1 = (pos + step) | 0;
      const sum = i32(mid, i0) + i32(mid, i0 + 1);
      mono[pad + out++] = i1 - i0 === 3 ? (sum + i32(mid, i0 + 2)) * m3 : sum * m2;
      if (++cnt === 32) {
        sideBlocks[bIdx++] = 0;
        cnt = 0;
      }
      pos += step;
    }
    this.outIdx = out;
    this.blockIdx = bIdx;
    this.sideCnt = cnt;
    this.srcPos = Math.max(0, pos - len);
  }

  private pushFlacDown(
    mid: Int32Array,
    side: Int32Array | null,
    len: number,
    step: number,
    midScale: number,
    sideScale: number,
  ) {
    const mono = this.mono;
    const sideBlocks = this.sideBlocks;
    const pad = this.pad;
    let out = this.outIdx;
    const target = this.maxSamples;
    let bIdx = this.blockIdx;
    let acc = this.sideAcc;
    let cnt = this.sideCnt;
    let pos = this.srcPos;
    while (pos + step <= len && out < target) {
      const i0 = pos | 0;
      const i1 = (pos + step) | 0;
      let mSum = 0;
      let sSum = 0;
      for (let k = i0; k < i1; k++) {
        mSum += mid[k] ?? 0;
        if (side) sSum += side[k] ?? 0;
      }
      const inv = 1 / (i1 - i0);
      mono[pad + out++] = mSum * inv * midScale;
      if (side) {
        const d = sSum * inv * sideScale;
        acc += d * d;
      }
      if (++cnt === 32) {
        sideBlocks[bIdx++] = acc;
        acc = 0;
        cnt = 0;
      }
      pos += step;
    }
    this.outIdx = out;
    this.blockIdx = bIdx;
    this.sideAcc = acc;
    this.sideCnt = cnt;
    this.srcPos = Math.max(0, pos - len);
  }

  private prevOrFlac(arr: Int32Array, idx: number, scale: number, prev: number) {
    if (idx < 0) return this.hasPrev ? prev : 0;
    return (arr[idx] ?? 0) * scale;
  }

  private pushFlacUp(
    mid: Int32Array,
    side: Int32Array | null,
    len: number,
    step: number,
    midScale: number,
    sideScale: number,
  ) {
    let pos = this.srcPos;
    while (pos < len - 1 && this.outIdx < this.maxSamples) {
      const i0 = pos < 0 ? -1 : pos | 0;
      const frac = pos - i0;
      const m0 = this.prevOrFlac(mid, i0, midScale, this.prevM);
      const m1 = (mid[i0 + 1] ?? 0) * midScale;
      const s0 = side ? this.prevOrFlac(side, i0, sideScale, this.prevS) : 0;
      const s1 = side ? (side[i0 + 1] ?? 0) * sideScale : 0;
      this.emit(m0 + (m1 - m0) * frac, s0 + (s1 - s0) * frac);
      pos += step;
    }
    const last = len - 1;
    this.prevM = (mid[last] ?? 0) * midScale;
    this.prevS = side ? (side[last] ?? 0) * sideScale : 0;
    this.hasPrev = true;
    this.srcPos = pos - len;
  }

  pushInterleavedInt16(data: Int16Array, frames: number, channels: number, sampleRate: number) {
    if (frames <= 0 || this.outIdx >= this.maxSamples) return;
    if (sampleRate === ANALYSIS_RATE && channels === 2) {
      this.pushStereoInt16At16k(data, frames);
      return;
    }
    if (sampleRate > ANALYSIS_RATE) {
      this.pushInterleavedInt16Down(data, frames, channels, sampleRate / ANALYSIS_RATE);
      return;
    }
    const inv = 1 / 32_768;
    const step = sampleRate / ANALYSIS_RATE;
    let pos = this.srcPos;
    while (pos < frames - 1 && this.outIdx < this.maxSamples) {
      const i0 = pos < 0 ? -1 : pos | 0;
      const frac = pos - i0;
      const m0 = this.int16Mono(data, channels, i0, inv);
      const m1 = this.int16Mono(data, channels, i0 + 1, inv);
      const s0 = channels === 2 ? this.int16Side(data, i0, inv) : 0;
      const s1 = channels === 2 ? this.int16Side(data, i0 + 1, inv) : 0;
      this.emit(m0 + (m1 - m0) * frac, s0 + (s1 - s0) * frac);
      pos += step;
    }
    this.prevM = this.int16Mono(data, channels, frames - 1, inv);
    this.prevS = channels === 2 ? this.int16Side(data, frames - 1, inv) : 0;
    this.hasPrev = true;
    this.srcPos = pos - frames;
  }

  private int16Mono(data: Int16Array, channels: number, idx: number, inv: number) {
    if (idx < 0) return this.hasPrev ? this.prevM : 0;
    if (channels === 2) return ((data[idx * 2] ?? 0) + (data[idx * 2 + 1] ?? 0)) * (inv * 0.5);
    return (data[idx] ?? 0) * inv;
  }

  private int16Side(data: Int16Array, idx: number, inv: number) {
    if (idx < 0) return this.hasPrev ? this.prevS : 0;
    return ((data[idx * 2] ?? 0) - (data[idx * 2 + 1] ?? 0)) * (inv * 0.5);
  }

  private pushInterleavedInt16Down(
    data: Int16Array,
    frames: number,
    channels: number,
    step: number,
  ) {
    const mono = this.mono;
    const sideBlocks = this.sideBlocks;
    const pad = this.pad;
    let out = this.outIdx;
    const target = this.maxSamples;
    let bIdx = this.blockIdx;
    let acc = this.sideAcc;
    let cnt = this.sideCnt;
    let pos = this.srcPos;
    const invStereo = 1 / 65_536;
    const invMono = 1 / 32_768;
    while (pos + step <= frames && out < target) {
      const i0 = pos | 0;
      const i1 = (pos + step) | 0;
      const count = i1 - i0;
      if (channels === 2) {
        let mSum = 0;
        let dSum = 0;
        for (let k = i0; k < i1; k++) {
          const l = data[k * 2] ?? 0;
          const r = data[k * 2 + 1] ?? 0;
          mSum += l + r;
          dSum += l - r;
        }
        const scale = invStereo / count;
        mono[pad + out++] = mSum * scale;
        const d = dSum * scale;
        acc += d * d;
      } else {
        let mSum = 0;
        for (let k = i0; k < i1; k++) mSum += data[k] ?? 0;
        mono[pad + out++] = (mSum * invMono) / count;
      }
      if (++cnt === 32) {
        sideBlocks[bIdx++] = acc;
        acc = 0;
        cnt = 0;
      }
      pos += step;
    }
    this.outIdx = out;
    this.blockIdx = bIdx;
    this.sideAcc = acc;
    this.sideCnt = cnt;
    this.srcPos = Math.max(0, pos - frames);
  }

  pushStereoInt16At16k(stereo: Int16Array, frames: number) {
    const take = Math.min(frames, this.maxSamples - this.outIdx);
    if (take <= 0) return;
    const mono = this.mono;
    const sideBlocks = this.sideBlocks;
    const pad = this.pad;
    let out = this.outIdx;
    let bIdx = this.blockIdx;
    let acc = this.sideAcc;
    let cnt = this.sideCnt;
    const inv = 1 / 65_536;
    for (let i = 0; i < take; i++) {
      const l = i16(stereo, i << 1);
      const r = i16(stereo, (i << 1) + 1);
      mono[pad + out++] = (l + r) * inv;
      const d = (l - r) * inv;
      acc += d * d;
      if (++cnt === 32) {
        sideBlocks[bIdx++] = acc;
        acc = 0;
        cnt = 0;
      }
    }
    this.outIdx = out;
    this.blockIdx = bIdx;
    this.sideAcc = acc;
    this.sideCnt = cnt;
  }
}
