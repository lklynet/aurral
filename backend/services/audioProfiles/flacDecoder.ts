import { readSync } from "node:fs";
import type { PcmSink } from "./pcmResampler.ts";

const BIT_DEPTHS = [0, 8, 12, 0, 16, 20, 24, 32];
const HEADER_RATES = [
  0, 88_200, 176_400, 192_000, 8_000, 16_000, 22_050, 24_000, 32_000, 44_100, 48_000, 96_000,
];
const MAX_BLOCK = 65_536;
const SMALL_AUDIO_LIMIT = 1_500_000;

const u8 = (a: Uint8Array, i: number) => a[i] ?? 0;
const i32 = (a: Int32Array, i: number) => a[i] ?? 0;

const crc8Table = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let b = 0; b < 8; b++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff;
  crc8Table[i] = c;
}

function crc8(buf: Uint8Array, start: number, end: number) {
  let c = 0;
  for (let i = start; i < end; i++) c = u8(crc8Table, c ^ u8(buf, i));
  return c;
}

type FlacInfo = {
  sampleRate: number;
  channels: number;
  bps: number;
  totalSamples: number;
  audioStart: number;
  seekOffset: number;
  seekSample: number;
};

type BitState = {
  buf: Uint8Array;
  pos: number;
  end: number;
  bits: number;
  cnt: number;
};

function readU24(st: BitState, n: number) {
  if (n === 0) return 0;
  let { bits, cnt, pos } = st;
  const { buf, end } = st;
  while (cnt < n && pos < end) {
    bits = (bits << 8) | u8(buf, pos++);
    cnt += 8;
  }
  cnt -= n;
  st.bits = bits;
  st.cnt = cnt;
  st.pos = pos;
  return (bits >>> cnt) & ((1 << n) - 1);
}

function readU(st: BitState, n: number) {
  if (n <= 24) return readU24(st, n);
  const hi = readU24(st, n - 16);
  const lo = readU24(st, 16);
  return (hi << 16) | lo;
}

function readS(st: BitState, n: number) {
  const u = readU(st, n);
  const sh = 32 - n;
  return (u << sh) >> sh;
}

function readUnary(st: BitState) {
  let q = 0;
  let { bits, cnt, pos } = st;
  const { buf, end } = st;
  while (cnt > 0 || pos < end) {
    if (cnt === 0) {
      bits = u8(buf, pos++);
      cnt = 8;
    }
    const v = bits << (32 - cnt);
    if (v !== 0) {
      const lz = Math.clz32(v);
      cnt -= lz + 1;
      st.bits = bits;
      st.cnt = cnt;
      st.pos = pos;
      return q + lz;
    }
    q += cnt;
    cnt = 0;
  }
  return -1;
}

function readZeroRun(st: BitState, initialQ: number) {
  let q = initialQ;
  const { buf, end } = st;
  let pos = st.pos;
  while (pos < end) {
    const b = u8(buf, pos++);
    if (b !== 0) {
      const lz = Math.clz32(b) - 24;
      st.pos = pos;
      st.bits = b;
      st.cnt = 7 - lz;
      return q + lz;
    }
    q += 8;
  }
  return -1;
}

function decodeRiceFast(st: BitState, out: Int32Array, idx: number, target: number, param: number) {
  const { buf, end } = st;
  const safeEnd = end - 4;
  let { pos, bits, cnt } = st;
  const pMask = (1 << param) - 1;
  while (idx < target && pos <= safeEnd) {
    if (cnt <= 16) {
      bits = (bits << 16) | (u8(buf, pos) << 8) | u8(buf, pos + 1);
      pos += 2;
      cnt += 16;
    }
    const v = bits << (32 - cnt);
    let q: number;
    if (v !== 0) {
      q = Math.clz32(v);
      cnt -= q + 1;
    } else {
      st.pos = pos;
      q = readZeroRun(st, cnt);
      if (q < 0) return -1;
      ({ pos, bits, cnt } = st);
    }
    if (cnt < param) {
      bits = (bits << 16) | (u8(buf, pos) << 8) | u8(buf, pos + 1);
      pos += 2;
      cnt += 16;
    }
    cnt -= param;
    const folded = (q << param) | ((bits >>> cnt) & pMask);
    out[idx++] = (folded >>> 1) ^ -(folded & 1);
  }
  st.pos = pos;
  st.bits = bits;
  st.cnt = cnt;
  return idx;
}

function decodeRiceTail(st: BitState, out: Int32Array, idx: number, target: number, param: number) {
  const { buf, end } = st;
  let { pos, bits, cnt } = st;
  const pMask = (1 << param) - 1;
  while (idx < target) {
    while (cnt <= 24 && pos < end) {
      bits = (bits << 8) | u8(buf, pos++);
      cnt += 8;
    }
    const v = cnt === 0 ? 0 : bits << (32 - cnt);
    let q: number;
    if (v !== 0) {
      q = Math.clz32(v);
      cnt -= q + 1;
    } else {
      st.pos = pos;
      q = readZeroRun(st, cnt);
      if (q < 0) return false;
      ({ pos, bits, cnt } = st);
    }
    while (cnt < param && pos < end) {
      bits = (bits << 8) | u8(buf, pos++);
      cnt += 8;
    }
    cnt -= param;
    const folded = (q << param) | (param > 0 ? (bits >>> cnt) & pMask : 0);
    out[idx++] = (folded >>> 1) ^ -(folded & 1);
  }
  st.pos = pos;
  st.bits = bits;
  st.cnt = cnt;
  return true;
}

function decodeRicePartition(
  st: BitState,
  out: Int32Array,
  idx: number,
  nSamples: number,
  param: number,
) {
  const target = idx + nSamples;
  let cur = idx;
  if (param >= 1 && param <= 16) {
    cur = decodeRiceFast(st, out, cur, target, param);
    if (cur < 0) return false;
  }
  if (cur < target) return decodeRiceTail(st, out, cur, target, param);
  return true;
}

function decodeWideRicePartition(
  st: BitState,
  out: Int32Array,
  idx: number,
  nSamples: number,
  param: number,
) {
  const target = idx + nSamples;
  const mult = 2 ** param;
  while (idx < target) {
    const q = readUnary(st);
    if (q < 0) return false;
    const folded = q * mult + readU(st, param);
    const half = Math.floor(folded / 2);
    out[idx++] = folded & 1 ? -half - 1 : half;
  }
  return true;
}

function decodeRawPartition(
  st: BitState,
  out: Int32Array,
  idx: number,
  nSamples: number,
  rawBits: number,
) {
  if (rawBits === 0) {
    out.fill(0, idx, idx + nSamples);
    return true;
  }
  for (let i = 0; i < nSamples; i++) out[idx + i] = readS(st, rawBits);
  return true;
}

function decodeResidual(st: BitState, out: Int32Array, blockSize: number, order: number) {
  const method = readU24(st, 2);
  if (method > 1) return false;
  const paramBits = method === 0 ? 4 : 5;
  const escapeCode = method === 0 ? 15 : 31;
  const partOrder = readU24(st, 4);
  const parts = 1 << partOrder;
  const partSize = blockSize >>> partOrder;
  let idx = order;
  for (let p = 0; p < parts; p++) {
    const param = readU24(st, paramBits);
    const nSamples = p === 0 ? partSize - order : partSize;
    if (nSamples < 0 || idx + nSamples > blockSize) return false;
    let ok: boolean;
    if (param === escapeCode) ok = decodeRawPartition(st, out, idx, nSamples, readU24(st, 5));
    else if (param <= 24) ok = decodeRicePartition(st, out, idx, nSamples, param);
    else ok = decodeWideRicePartition(st, out, idx, nSamples, param);
    if (!ok) return false;
    idx += nSamples;
  }
  return true;
}

function lpcInt32Prefix(
  out: Int32Array,
  qlp: Int32Array,
  order: number,
  stop: number,
  shift: number,
) {
  for (let i = order; i < stop; i++) {
    let sum = 0;
    for (let j = 0; j < order; j++) sum = (sum + Math.imul(i32(qlp, j), i32(out, i - 1 - j))) | 0;
    out[i] = (i32(out, i) + (sum >> shift)) | 0;
  }
}

function lpcInt32UpTo8(
  out: Int32Array,
  qlp: Int32Array,
  blockSize: number,
  order: number,
  shift: number,
) {
  for (let j = order; j < 8; j++) qlp[j] = 0;
  const start = Math.min(blockSize, 8);
  lpcInt32Prefix(out, qlp, order, start, shift);
  if (start >= blockSize) return;
  const c0 = i32(qlp, 0);
  const c1 = i32(qlp, 1);
  const c2 = i32(qlp, 2);
  const c3 = i32(qlp, 3);
  const c4 = i32(qlp, 4);
  const c5 = i32(qlp, 5);
  const c6 = i32(qlp, 6);
  const c7 = i32(qlp, 7);
  let s0 = i32(out, 7);
  let s1 = i32(out, 6);
  let s2 = i32(out, 5);
  let s3 = i32(out, 4);
  let s4 = i32(out, 3);
  let s5 = i32(out, 2);
  let s6 = i32(out, 1);
  let s7 = i32(out, 0);
  for (let i = 8; i < blockSize; i++) {
    const sum =
      (Math.imul(c0, s0) +
        Math.imul(c1, s1) +
        Math.imul(c2, s2) +
        Math.imul(c3, s3) +
        Math.imul(c4, s4) +
        Math.imul(c5, s5) +
        Math.imul(c6, s6) +
        Math.imul(c7, s7)) |
      0;
    const v = (i32(out, i) + (sum >> shift)) | 0;
    out[i] = v;
    s7 = s6;
    s6 = s5;
    s5 = s4;
    s4 = s3;
    s3 = s2;
    s2 = s1;
    s1 = s0;
    s0 = v;
  }
}

function lpcInt32UpTo12(
  out: Int32Array,
  qlp: Int32Array,
  blockSize: number,
  order: number,
  shift: number,
) {
  for (let j = order; j < 12; j++) qlp[j] = 0;
  const start = Math.min(blockSize, 12);
  lpcInt32Prefix(out, qlp, order, start, shift);
  if (start >= blockSize) return;
  const c0 = i32(qlp, 0);
  const c1 = i32(qlp, 1);
  const c2 = i32(qlp, 2);
  const c3 = i32(qlp, 3);
  const c4 = i32(qlp, 4);
  const c5 = i32(qlp, 5);
  const c6 = i32(qlp, 6);
  const c7 = i32(qlp, 7);
  const c8 = i32(qlp, 8);
  const c9 = i32(qlp, 9);
  const c10 = i32(qlp, 10);
  const c11 = i32(qlp, 11);
  let s0 = i32(out, 11);
  let s1 = i32(out, 10);
  let s2 = i32(out, 9);
  let s3 = i32(out, 8);
  let s4 = i32(out, 7);
  let s5 = i32(out, 6);
  let s6 = i32(out, 5);
  let s7 = i32(out, 4);
  let s8 = i32(out, 3);
  let s9 = i32(out, 2);
  let s10 = i32(out, 1);
  let s11 = i32(out, 0);
  for (let i = 12; i < blockSize; i++) {
    const sum =
      (Math.imul(c0, s0) +
        Math.imul(c1, s1) +
        Math.imul(c2, s2) +
        Math.imul(c3, s3) +
        Math.imul(c4, s4) +
        Math.imul(c5, s5) +
        Math.imul(c6, s6) +
        Math.imul(c7, s7) +
        Math.imul(c8, s8) +
        Math.imul(c9, s9) +
        Math.imul(c10, s10) +
        Math.imul(c11, s11)) |
      0;
    const v = (i32(out, i) + (sum >> shift)) | 0;
    out[i] = v;
    s11 = s10;
    s10 = s9;
    s9 = s8;
    s8 = s7;
    s7 = s6;
    s6 = s5;
    s5 = s4;
    s4 = s3;
    s3 = s2;
    s2 = s1;
    s1 = s0;
    s0 = v;
  }
}

function lpcInt32(
  out: Int32Array,
  qlp: Int32Array,
  blockSize: number,
  order: number,
  shift: number,
) {
  if (order <= 8) lpcInt32UpTo8(out, qlp, blockSize, order, shift);
  else if (order <= 12) lpcInt32UpTo12(out, qlp, blockSize, order, shift);
  else lpcInt32Prefix(out, qlp, order, blockSize, shift);
}

function lpcFloat64Prefix(
  out: Int32Array,
  qlp: Int32Array,
  order: number,
  stop: number,
  inv: number,
) {
  for (let i = order; i < stop; i++) {
    let sum = 0;
    for (let j = 0; j < order; j++) sum += i32(qlp, j) * i32(out, i - 1 - j);
    out[i] = (i32(out, i) + Math.floor(sum * inv)) | 0;
  }
}

function lpcFloat64UpTo8(
  out: Int32Array,
  qlp: Int32Array,
  blockSize: number,
  order: number,
  inv: number,
) {
  for (let j = order; j < 8; j++) qlp[j] = 0;
  const start = Math.min(blockSize, 8);
  lpcFloat64Prefix(out, qlp, order, start, inv);
  if (start >= blockSize) return;
  const c0 = i32(qlp, 0);
  const c1 = i32(qlp, 1);
  const c2 = i32(qlp, 2);
  const c3 = i32(qlp, 3);
  const c4 = i32(qlp, 4);
  const c5 = i32(qlp, 5);
  const c6 = i32(qlp, 6);
  const c7 = i32(qlp, 7);
  let s0 = i32(out, 7);
  let s1 = i32(out, 6);
  let s2 = i32(out, 5);
  let s3 = i32(out, 4);
  let s4 = i32(out, 3);
  let s5 = i32(out, 2);
  let s6 = i32(out, 1);
  let s7 = i32(out, 0);
  for (let i = 8; i < blockSize; i++) {
    const sum = c0 * s0 + c1 * s1 + c2 * s2 + c3 * s3 + c4 * s4 + c5 * s5 + c6 * s6 + c7 * s7;
    const v = (i32(out, i) + Math.floor(sum * inv)) | 0;
    out[i] = v;
    s7 = s6;
    s6 = s5;
    s5 = s4;
    s4 = s3;
    s3 = s2;
    s2 = s1;
    s1 = s0;
    s0 = v;
  }
}

function lpcFloat64UpTo12(
  out: Int32Array,
  qlp: Int32Array,
  blockSize: number,
  order: number,
  inv: number,
) {
  for (let j = order; j < 12; j++) qlp[j] = 0;
  const start = Math.min(blockSize, 12);
  lpcFloat64Prefix(out, qlp, order, start, inv);
  if (start >= blockSize) return;
  const c0 = i32(qlp, 0);
  const c1 = i32(qlp, 1);
  const c2 = i32(qlp, 2);
  const c3 = i32(qlp, 3);
  const c4 = i32(qlp, 4);
  const c5 = i32(qlp, 5);
  const c6 = i32(qlp, 6);
  const c7 = i32(qlp, 7);
  const c8 = i32(qlp, 8);
  const c9 = i32(qlp, 9);
  const c10 = i32(qlp, 10);
  const c11 = i32(qlp, 11);
  let s0 = i32(out, 11);
  let s1 = i32(out, 10);
  let s2 = i32(out, 9);
  let s3 = i32(out, 8);
  let s4 = i32(out, 7);
  let s5 = i32(out, 6);
  let s6 = i32(out, 5);
  let s7 = i32(out, 4);
  let s8 = i32(out, 3);
  let s9 = i32(out, 2);
  let s10 = i32(out, 1);
  let s11 = i32(out, 0);
  for (let i = 12; i < blockSize; i++) {
    const sum =
      c0 * s0 +
      c1 * s1 +
      c2 * s2 +
      c3 * s3 +
      c4 * s4 +
      c5 * s5 +
      c6 * s6 +
      c7 * s7 +
      c8 * s8 +
      c9 * s9 +
      c10 * s10 +
      c11 * s11;
    const v = (i32(out, i) + Math.floor(sum * inv)) | 0;
    out[i] = v;
    s11 = s10;
    s10 = s9;
    s9 = s8;
    s8 = s7;
    s7 = s6;
    s6 = s5;
    s5 = s4;
    s4 = s3;
    s3 = s2;
    s2 = s1;
    s1 = s0;
    s0 = v;
  }
}

function lpcFloat64(
  out: Int32Array,
  qlp: Int32Array,
  blockSize: number,
  order: number,
  shift: number,
) {
  const inv = 1 / (1 << shift);
  if (order <= 8) lpcFloat64UpTo8(out, qlp, blockSize, order, inv);
  else if (order <= 12) lpcFloat64UpTo12(out, qlp, blockSize, order, inv);
  else lpcFloat64Prefix(out, qlp, order, blockSize, inv);
}

function restoreFixed(out: Int32Array, blockSize: number, order: number) {
  if (order === 1) {
    for (let i = 1; i < blockSize; i++) out[i] = i32(out, i) + i32(out, i - 1);
  } else if (order === 2) {
    for (let i = 2; i < blockSize; i++) {
      out[i] = i32(out, i) + (i32(out, i - 1) << 1) - i32(out, i - 2);
    }
  } else if (order === 3) {
    for (let i = 3; i < blockSize; i++) {
      out[i] = i32(out, i) + 3 * i32(out, i - 1) - 3 * i32(out, i - 2) + i32(out, i - 3);
    }
  } else if (order === 4) {
    for (let i = 4; i < blockSize; i++) {
      out[i] =
        i32(out, i) +
        (i32(out, i - 1) << 2) -
        6 * i32(out, i - 2) +
        (i32(out, i - 3) << 2) -
        i32(out, i - 4);
    }
  }
}

function decodeLpcSubframe(
  st: BitState,
  out: Int32Array,
  qlp: Int32Array,
  blockSize: number,
  bps: number,
  order: number,
) {
  for (let i = 0; i < order; i++) out[i] = readS(st, bps);
  const prec = readU24(st, 4) + 1;
  const shift = readS(st, 5);
  if (shift < 0 || prec > 15) return false;
  let sumAbs = 0;
  for (let i = 0; i < order; i++) {
    const c = readS(st, prec);
    qlp[i] = c;
    sumAbs += c < 0 ? -c : c;
  }
  if (!decodeResidual(st, out, blockSize, order)) return false;
  if (sumAbs * (1 << (bps - 1)) < 2_147_483_647) lpcInt32(out, qlp, blockSize, order, shift);
  else lpcFloat64(out, qlp, blockSize, order, shift);
  return true;
}

function decodeSubframeBody(
  st: BitState,
  out: Int32Array,
  qlp: Int32Array,
  blockSize: number,
  bps: number,
  type: number,
) {
  if (type === 0) {
    out.fill(readS(st, bps), 0, blockSize);
    return true;
  }
  if (type === 1) {
    for (let i = 0; i < blockSize; i++) out[i] = readS(st, bps);
    return true;
  }
  if (type >= 8 && type <= 12) {
    const order = type - 8;
    for (let i = 0; i < order; i++) out[i] = readS(st, bps);
    if (!decodeResidual(st, out, blockSize, order)) return false;
    restoreFixed(out, blockSize, order);
    return true;
  }
  if (type >= 32) return decodeLpcSubframe(st, out, qlp, blockSize, bps, type - 31);
  return false;
}

function decodeSubframe(
  st: BitState,
  out: Int32Array,
  qlp: Int32Array,
  blockSize: number,
  rawBps: number,
) {
  if (readU24(st, 1) !== 0) return false;
  const type = readU24(st, 6);
  let bps = rawBps;
  let wasted = 0;
  if (readU24(st, 1) === 1) {
    wasted = readUnary(st) + 1;
    if (wasted <= 0 || wasted >= bps) return false;
    bps -= wasted;
  }
  if (!decodeSubframeBody(st, out, qlp, blockSize, bps, type)) return false;
  if (wasted > 0) for (let i = 0; i < blockSize; i++) out[i] = i32(out, i) << wasted;
  return true;
}

function readExact(fd: number, buf: Buffer, len: number, offset: number) {
  let got = 0;
  while (got < len) {
    const n = readSync(fd, buf, got, len - got, offset + got);
    if (n <= 0) break;
    got += n;
  }
  return got;
}

function parseSeektable(buf: Buffer, len: number, targetSample: number) {
  let bestOffset = -1;
  let bestSample = 0;
  for (let i = 0; i + 18 <= len; i += 18) {
    const sHi = buf.readUInt32BE(i);
    const sLo = buf.readUInt32BE(i + 4);
    if (sHi === 0xffff_ffff && sLo === 0xffff_ffff) continue;
    const sample = sHi * 4_294_967_296 + sLo;
    if (sample > targetSample) break;
    const oHi = buf.readUInt32BE(i + 8);
    const oLo = buf.readUInt32BE(i + 12);
    bestSample = sample;
    bestOffset = oHi * 4_294_967_296 + oLo;
  }
  return { bestOffset, bestSample };
}

function readMetaHeader(
  fd: number,
  pos: number,
  hdrBuf: Buffer,
  firstRead: number,
  metaHdr: Buffer,
) {
  if (pos + 4 <= firstRead) {
    return {
      last: (u8(hdrBuf, pos) & 0x80) !== 0,
      type: u8(hdrBuf, pos) & 0x7f,
      len: (u8(hdrBuf, pos + 1) << 16) | (u8(hdrBuf, pos + 2) << 8) | u8(hdrBuf, pos + 3),
    };
  }
  if (readExact(fd, metaHdr, 4, pos) < 4) return null;
  return {
    last: (u8(metaHdr, 0) & 0x80) !== 0,
    type: u8(metaHdr, 0) & 0x7f,
    len: (u8(metaHdr, 1) << 16) | (u8(metaHdr, 2) << 8) | u8(metaHdr, 3),
  };
}

function parseStreamInfo(hdrBuf: Buffer, pos: number) {
  const b12 = u8(hdrBuf, pos + 12);
  const b13 = u8(hdrBuf, pos + 13);
  return {
    sampleRate: (u8(hdrBuf, pos + 10) << 12) | (u8(hdrBuf, pos + 11) << 4) | (b12 >>> 4),
    channels: ((b12 >>> 1) & 7) + 1,
    bps: (((b12 & 1) << 4) | (b13 >>> 4)) + 1,
    totalSamples: (b13 & 0x0f) * 4_294_967_296 + hdrBuf.readUInt32BE(pos + 14),
  };
}

function readSeekBlock(
  fd: number,
  pos: number,
  len: number,
  hdrBuf: Buffer,
  firstRead: number,
  targetSample: number,
) {
  const stBuf = pos + len <= firstRead ? hdrBuf.subarray(pos, pos + len) : Buffer.allocUnsafe(len);
  if (pos + len > firstRead && readExact(fd, stBuf, len, pos) < len) return null;
  return parseSeektable(stBuf, len, targetSample);
}

function validStreamInfo(stream: { sampleRate: number; channels: number; bps: number }) {
  return (
    stream.sampleRate > 0 &&
    stream.channels >= 1 &&
    stream.channels <= 2 &&
    stream.bps >= 8 &&
    stream.bps <= 24
  );
}

function shouldReadSeek(
  meta: { type: number; len: number },
  targetStartSec: number,
  sampleRate: number,
) {
  return (
    meta.type === 3 && targetStartSec > 0 && sampleRate > 0 && meta.len >= 18 && meta.len <= 65_536
  );
}

function readFlacInfo(
  fd: number,
  fileSize: number,
  targetStartSec: number,
  hdrBuf: Buffer,
  metaHdr: Buffer,
): FlacInfo | null {
  const firstRead = readExact(fd, hdrBuf, Math.min(hdrBuf.length, fileSize), 0);
  if (firstRead < 42 || hdrBuf.toString("latin1", 0, 4) !== "fLaC") return null;
  let pos = 4;
  let stream = { sampleRate: 0, channels: 0, bps: 0, totalSamples: 0 };
  let seekOffset = -1;
  let seekSample = 0;

  while (pos + 4 <= fileSize) {
    const meta = readMetaHeader(fd, pos, hdrBuf, firstRead, metaHdr);
    if (!meta) return null;
    pos += 4;
    if (meta.type === 0 && meta.len >= 34 && pos + 34 <= firstRead) {
      stream = parseStreamInfo(hdrBuf, pos);
    } else if (shouldReadSeek(meta, targetStartSec, stream.sampleRate)) {
      const found = readSeekBlock(
        fd,
        pos,
        meta.len,
        hdrBuf,
        firstRead,
        Math.floor(targetStartSec * stream.sampleRate),
      );
      if (!found) return null;
      seekOffset = found.bestOffset;
      seekSample = found.bestSample;
    }
    pos += meta.len;
    if (meta.last) break;
  }
  return validStreamInfo(stream) ? { ...stream, audioStart: pos, seekOffset, seekSample } : null;
}

type FrameHeader = {
  blockSize: number;
  sampleRate: number;
  chCode: number;
  bps: number;
  samplePos: number;
  variableBlock: boolean;
  dataStart: number;
};

function decodeUtf8Number(buf: Uint8Array, start: number, end: number) {
  const b0 = u8(buf, start);
  if (b0 < 0x80) return { value: b0, next: start + 1 };
  const extra = Math.clz32((~b0 & 0xff) << 24) - 1;
  if (extra < 1 || extra > 6 || start + 1 + extra > end) return null;
  let value = b0 & ((1 << (6 - extra)) - 1);
  for (let i = 1; i <= extra; i++) {
    const bx = u8(buf, start + i);
    if ((bx & 0xc0) !== 0x80) return null;
    value = value * 64 + (bx & 0x3f);
  }
  return { value, next: start + 1 + extra };
}

function readBlockSize(buf: Uint8Array, p: number, bsCode: number) {
  if (bsCode === 1) return { blockSize: 192, next: p };
  if (bsCode <= 5) return { blockSize: 576 << (bsCode - 2), next: p };
  if (bsCode === 6) return { blockSize: u8(buf, p) + 1, next: p + 1 };
  if (bsCode === 7) return { blockSize: ((u8(buf, p) << 8) | u8(buf, p + 1)) + 1, next: p + 2 };
  return { blockSize: 256 << (bsCode - 8), next: p };
}

function readSampleRate(buf: Uint8Array, p: number, srCode: number, fallback: number) {
  if (srCode === 0) return { sampleRate: fallback, next: p };
  if (srCode <= 11) return { sampleRate: HEADER_RATES[srCode] ?? fallback, next: p };
  if (srCode === 12) return { sampleRate: u8(buf, p) * 1000, next: p + 1 };
  const raw = (u8(buf, p) << 8) | u8(buf, p + 1);
  return { sampleRate: srCode === 13 ? raw : raw * 10, next: p + 2 };
}

function isSupportedChannel(chCode: number) {
  return chCode === 0 || chCode === 1 || (chCode >= 8 && chCode <= 10);
}

function parseHeaderPrefix(buf: Uint8Array, pos: number, end: number) {
  if (pos + 8 > end || u8(buf, pos) !== 0xff || (u8(buf, pos + 1) & 0xfe) !== 0xf8) return null;
  const b2 = u8(buf, pos + 2);
  const b3 = u8(buf, pos + 3);
  const bsCode = b2 >>> 4;
  const srCode = b2 & 0x0f;
  const chCode = b3 >>> 4;
  if (bsCode === 0 || srCode === 15 || (b3 & 1) !== 0 || !isSupportedChannel(chCode)) return null;
  return {
    variableBlock: (u8(buf, pos + 1) & 1) === 1,
    bsCode,
    srCode,
    chCode,
    bpsCode: (b3 >>> 1) & 7,
  };
}

function parseFrameHeader(
  buf: Uint8Array,
  pos: number,
  end: number,
  info: FlacInfo,
): FrameHeader | null {
  const pre = parseHeaderPrefix(buf, pos, end);
  if (!pre) return null;
  const num = decodeUtf8Number(buf, pos + 4, end);
  if (!num) return null;
  const bs = readBlockSize(buf, num.next, pre.bsCode);
  if (bs.blockSize <= 0 || bs.blockSize > MAX_BLOCK || bs.next >= end) return null;
  const sr = readSampleRate(buf, bs.next, pre.srCode, info.sampleRate);
  if (sr.next >= end || crc8(buf, pos, sr.next) !== u8(buf, sr.next)) return null;
  const bps = pre.bpsCode === 0 ? info.bps : (BIT_DEPTHS[pre.bpsCode] ?? info.bps);
  const samplePos = pre.variableBlock ? num.value : num.value * bs.blockSize;
  return {
    blockSize: bs.blockSize,
    sampleRate: sr.sampleRate,
    chCode: pre.chCode,
    bps,
    samplePos,
    variableBlock: pre.variableBlock,
    dataStart: sr.next + 1,
  };
}

function findFrameAtSample(buf: Uint8Array, len: number, info: FlacInfo, targetSample: number) {
  let lo = 0;
  let hi = len;
  let bestPos = 0;
  for (let step = 0; step < 12 && hi - lo > 4096; step++) {
    const mid = (lo + hi) >>> 1;
    let p = mid;
    let found: FrameHeader | null = null;
    while (p + 16 < hi && p - mid < 65_536) {
      found = parseFrameHeader(buf, p, len, info);
      if (found) break;
      p++;
    }
    if (!found) {
      hi = mid;
      continue;
    }
    if (found.samplePos <= targetSample) {
      bestPos = p;
      lo = p + 1;
    } else {
      hi = mid;
    }
  }
  return bestPos;
}

function decorrelateStereo(ch0: Int32Array, ch1: Int32Array, blockSize: number, chCode: number) {
  if (chCode === 1) {
    for (let i = 0; i < blockSize; i++) {
      const l = i32(ch0, i);
      const r = i32(ch1, i);
      ch0[i] = l + r;
      ch1[i] = l - r;
    }
  } else if (chCode === 8) {
    for (let i = 0; i < blockSize; i++) ch0[i] = (i32(ch0, i) << 1) - i32(ch1, i);
  } else if (chCode === 9) {
    for (let i = 0; i < blockSize; i++) {
      const d = i32(ch0, i);
      ch0[i] = (i32(ch1, i) << 1) + d;
      ch1[i] = d;
    }
  }
}

export type DecodeSession = {
  fillTo: (targetSamples: number) => boolean | Promise<boolean>;
  close: () => void;
};

export function createFlacDecoder(sharedBuf: Buffer) {
  const ch0 = new Int32Array(MAX_BLOCK);
  const ch1 = new Int32Array(MAX_BLOCK);
  const qlp = new Int32Array(32);
  const hdrBuf = Buffer.allocUnsafe(4096);
  const metaHdr = Buffer.allocUnsafe(4);
  const st: BitState = { buf: sharedBuf, pos: 0, end: 0, bits: 0, cnt: 0 };

  function decodeFrameChannels(hdr: FrameHeader, sink: PcmSink) {
    const { blockSize, chCode, bps, sampleRate } = hdr;
    const scale = 1 / (1 << (bps - 1));
    if (chCode === 0) {
      if (!decodeSubframe(st, ch0, qlp, blockSize, bps)) return false;
      sink.pushFlacBlock(ch0, null, blockSize, sampleRate, scale, 0);
      return true;
    }
    const bps0 = chCode === 9 ? bps + 1 : bps;
    const bps1 = chCode === 8 || chCode === 10 ? bps + 1 : bps;
    if (!decodeSubframe(st, ch0, qlp, blockSize, bps0)) return false;
    if (!decodeSubframe(st, ch1, qlp, blockSize, bps1)) return false;
    decorrelateStereo(ch0, ch1, blockSize, chCode);
    const midScale = chCode === 10 ? scale : scale * 0.5;
    sink.pushFlacBlock(ch0, ch1, blockSize, sampleRate, midScale, scale * 0.5);
    return true;
  }

  return function openFlac(
    fd: number,
    fileSize: number,
    startSec: number,
    durationSec: number,
    sink: PcmSink,
  ): DecodeSession | null {
    const info = readFlacInfo(fd, fileSize, startSec, hdrBuf, metaHdr);
    if (!info) return null;

    const audioBytes = fileSize - info.audioStart;
    if (audioBytes < 16) return null;
    const targetStartSample = Math.floor(startSec * info.sampleRate);
    const dur = durationSec > 0 ? durationSec : info.totalSamples / info.sampleRate;
    const bytesPerSec = dur > 0 ? audioBytes / dur : 140_000;
    let filePos: number;
    let skipToSample = 0;
    let initialBytes: number;

    if (startSec <= 0) {
      filePos = info.audioStart;
      initialBytes = Math.min(
        sharedBuf.length,
        audioBytes,
        Math.max(327_680, Math.ceil(bytesPerSec * 18)),
      );
    } else if (info.seekOffset >= 0) {
      filePos = info.audioStart + info.seekOffset;
      skipToSample = targetStartSample;
      const skipAheadSec = Math.max(0, (targetStartSample - info.seekSample) / info.sampleRate);
      initialBytes = Math.min(
        sharedBuf.length,
        fileSize - filePos,
        Math.max(327_680, Math.ceil(bytesPerSec * (18 + skipAheadSec))),
      );
    } else if (audioBytes <= SMALL_AUDIO_LIMIT) {
      filePos = info.audioStart;
      initialBytes = audioBytes;
      skipToSample = targetStartSample;
    } else {
      const frac = dur > 0 ? Math.min(0.85, Math.max(0, startSec / dur)) : 0.25;
      filePos = info.audioStart + Math.floor(audioBytes * frac);
      initialBytes = Math.min(
        sharedBuf.length,
        fileSize - filePos,
        Math.max(327_680, Math.ceil(bytesPerSec * 18)),
      );
    }

    let bufLen = readExact(fd, sharedBuf, initialBytes, filePos);
    filePos += bufLen;
    let pos =
      skipToSample > 0 && bufLen > 0 ? findFrameAtSample(sharedBuf, bufLen, info, skipToSample) : 0;
    let decodedFrames = 0;

    function refill() {
      if (filePos >= fileSize) return false;
      const carry = Math.max(0, bufLen - pos);
      if (carry > 0 && pos > 0) sharedBuf.copyWithin(0, pos, bufLen);
      const space = sharedBuf.length - carry;
      if (space <= 0) return false;
      const n = readExact(
        fd,
        sharedBuf.subarray(carry),
        Math.min(space, fileSize - filePos),
        filePos,
      );
      if (n <= 0) return false;
      filePos += n;
      bufLen = carry + n;
      pos = 0;
      return true;
    }

    return {
      fillTo(targetSamples: number) {
        sink.setTarget(targetSamples);
        while (!sink.done()) {
          if (pos + 65_536 > bufLen && filePos < fileSize) refill();
          if (pos + 16 >= bufLen) break;
          const hdr = parseFrameHeader(sharedBuf, pos, bufLen, info);
          if (!hdr) {
            pos++;
            continue;
          }
          if (skipToSample > 0 && hdr.samplePos + hdr.blockSize <= skipToSample) {
            pos = hdr.dataStart;
            continue;
          }
          st.buf = sharedBuf;
          st.pos = hdr.dataStart;
          st.end = bufLen;
          st.bits = 0;
          st.cnt = 0;
          if (!decodeFrameChannels(hdr, sink)) {
            if (filePos < fileSize && refill()) continue;
            pos++;
            continue;
          }
          decodedFrames++;
          pos = Math.max(pos + 1, st.pos - (st.cnt >>> 3) + 2);
        }
        return decodedFrames > 0;
      },
      close() {},
    };
  };
}
