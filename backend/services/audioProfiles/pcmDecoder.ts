import { readSync } from "node:fs";
import type { DecodeSession } from "./flacDecoder.ts";
import type { PcmSink } from "./pcmResampler.ts";

type PcmFormat = {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  isFloat: boolean;
  bigEndian: boolean;
  dataStart: number;
  dataSize: number;
};

function readExact(fd: number, buf: Buffer, len: number, offset: number) {
  let got = 0;
  while (got < len) {
    const n = readSync(fd, buf, got, len - got, offset + got);
    if (n <= 0) break;
    got += n;
  }
  return got;
}

function readChunkHeader(
  fd: number,
  pos: number,
  buf: Buffer,
  n: number,
  hdr: Buffer,
  bigEndian: boolean,
) {
  if (pos + 8 <= n) {
    return {
      id: buf.toString("latin1", pos, pos + 4),
      size: bigEndian ? buf.readUInt32BE(pos + 4) : buf.readUInt32LE(pos + 4),
    };
  }
  if (readExact(fd, hdr, 8, pos) < 8) return null;
  return {
    id: hdr.toString("latin1", 0, 4),
    size: bigEndian ? hdr.readUInt32BE(4) : hdr.readUInt32LE(4),
  };
}

function validWavFormat(fmt: number, bps: number, channels: number, sampleRate: number) {
  const isFloat = fmt === 3 && bps === 32;
  const isInt = fmt === 1 && (bps === 8 || bps === 16 || bps === 24 || bps === 32);
  return sampleRate > 0 && channels >= 1 && channels <= 2 && (isFloat || isInt);
}

function parseWav(fd: number, fileSize: number, buf: Buffer, hdr: Buffer): PcmFormat | null {
  const n = readExact(fd, buf, Math.min(4096, fileSize), 0);
  if (
    n < 44 ||
    buf.toString("latin1", 0, 4) !== "RIFF" ||
    buf.toString("latin1", 8, 12) !== "WAVE"
  ) {
    return null;
  }
  let pos = 12;
  let fmt = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;

  while (pos + 8 <= fileSize) {
    const chunk = readChunkHeader(fd, pos, buf, n, hdr, false);
    if (!chunk) break;
    pos += 8;
    if (chunk.id === "fmt " && chunk.size >= 16 && pos + 16 <= n) {
      fmt = buf.readUInt16LE(pos);
      channels = buf.readUInt16LE(pos + 2);
      sampleRate = buf.readUInt32LE(pos + 4);
      bitsPerSample = buf.readUInt16LE(pos + 14);
    } else if (chunk.id === "data") {
      dataStart = pos;
      dataSize = Math.min(chunk.size, fileSize - pos);
      break;
    }
    pos += chunk.size + (chunk.size & 1);
  }
  if (dataStart < 0 || !validWavFormat(fmt, bitsPerSample, channels, sampleRate)) return null;
  return {
    sampleRate,
    channels,
    bitsPerSample,
    isFloat: fmt === 3,
    bigEndian: false,
    dataStart,
    dataSize,
  };
}

function readExtended80(buf: Buffer, off: number) {
  const exp = ((buf[off] ?? 0) & 0x7f) * 256 + (buf[off + 1] ?? 0) - 16_383;
  const hi = buf.readUInt32BE(off + 2);
  const lo = buf.readUInt32BE(off + 6);
  return Math.round((hi * 4_294_967_296 + lo) * 2 ** (exp - 63));
}

function validAiffFormat(bps: number, channels: number, sampleRate: number) {
  const okBps = bps === 8 || bps === 16 || bps === 24;
  return sampleRate > 0 && channels >= 1 && channels <= 2 && okBps;
}

function isAiffHeader(buf: Buffer, n: number) {
  return (
    n >= 54 && buf.toString("latin1", 0, 4) === "FORM" && buf.toString("latin1", 8, 12) === "AIFF"
  );
}

function parseAiff(fd: number, fileSize: number, buf: Buffer, hdr: Buffer): PcmFormat | null {
  const n = readExact(fd, buf, Math.min(4096, fileSize), 0);
  if (!isAiffHeader(buf, n)) return null;
  let pos = 12;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;

  while (pos + 8 <= fileSize) {
    const chunk = readChunkHeader(fd, pos, buf, n, hdr, true);
    if (!chunk) break;
    pos += 8;
    if (chunk.id === "COMM" && chunk.size >= 18 && pos + 18 <= n) {
      channels = buf.readUInt16BE(pos);
      bitsPerSample = buf.readUInt16BE(pos + 6);
      sampleRate = readExtended80(buf, pos + 8);
    } else if (chunk.id === "SSND" && chunk.size >= 8) {
      const ssndOff = pos + 8 <= n ? buf.readUInt32BE(pos) : 0;
      dataStart = pos + 8 + ssndOff;
      dataSize = Math.min(Math.max(0, chunk.size - 8 - ssndOff), fileSize - dataStart);
      break;
    }
    pos += chunk.size + (chunk.size & 1);
  }
  if (dataStart < 0 || !validAiffFormat(bitsPerSample, channels, sampleRate)) return null;
  return {
    sampleRate,
    channels,
    bitsPerSample,
    isFloat: false,
    bigEndian: true,
    dataStart,
    dataSize,
  };
}

function readSample(buf: Buffer, off: number, fmt: PcmFormat) {
  if (fmt.isFloat) return buf.readFloatLE(off);
  if (fmt.bitsPerSample === 16) {
    return (fmt.bigEndian ? buf.readInt16BE(off) : buf.readInt16LE(off)) / 32_768;
  }
  if (fmt.bitsPerSample === 24) {
    const b0 = buf[off] ?? 0;
    const b1 = buf[off + 1] ?? 0;
    const b2 = buf[off + 2] ?? 0;
    const raw = fmt.bigEndian ? (b0 << 16) | (b1 << 8) | b2 : b0 | (b1 << 8) | (b2 << 16);
    return ((raw << 8) >> 8) / 8_388_608;
  }
  if (fmt.bitsPerSample === 32) return buf.readInt32LE(off) / 2_147_483_648;
  return fmt.bigEndian ? buf.readInt8(off) / 128 : ((buf[off] ?? 128) - 128) / 128;
}

export function createPcmDecoder(sharedBuf: Buffer) {
  const scratchL = new Float32Array(16_384);
  const scratchR = new Float32Array(16_384);
  const chunkHdr = Buffer.allocUnsafe(8);

  return function openPcm(
    fd: number,
    fileSize: number,
    startSec: number,
    sink: PcmSink,
  ): DecodeSession | null {
    const fmt =
      parseWav(fd, fileSize, sharedBuf, chunkHdr) ?? parseAiff(fd, fileSize, sharedBuf, chunkHdr);
    if (!fmt) return null;
    const bytesPerSample = fmt.bitsPerSample >>> 3;
    const frameBytes = bytesPerSample * fmt.channels;
    const startFrame = Math.floor(startSec * fmt.sampleRate);
    let filePos = fmt.dataStart + Math.min(fmt.dataSize, startFrame * frameBytes);
    const dataEnd = fmt.dataStart + fmt.dataSize;

    const fastInt16Le = !fmt.isFloat && !fmt.bigEndian && fmt.bitsPerSample === 16;

    return {
      fillTo(targetSamples: number) {
        sink.setTarget(targetSamples);
        const maxChunk = fastInt16Le
          ? Math.floor(Math.min(sharedBuf.length, 524_288) / frameBytes) * frameBytes
          : Math.floor(Math.min(sharedBuf.length, scratchL.length * frameBytes) / frameBytes) *
            frameBytes;
        while (!sink.done() && filePos < dataEnd) {
          const want = Math.min(maxChunk, dataEnd - filePos);
          const n = readExact(fd, sharedBuf, want, filePos);
          if (n < frameBytes) break;
          filePos += n;
          const frames = Math.floor(n / frameBytes);
          if (fastInt16Le && (sharedBuf.byteOffset & 1) === 0) {
            const view = new Int16Array(
              sharedBuf.buffer,
              sharedBuf.byteOffset,
              frames * fmt.channels,
            );
            sink.pushInterleavedInt16(view, frames, fmt.channels, fmt.sampleRate);
          } else if (fmt.channels === 2) {
            for (let i = 0; i < frames; i++) {
              const o = i * frameBytes;
              scratchL[i] = readSample(sharedBuf, o, fmt);
              scratchR[i] = readSample(sharedBuf, o + bytesPerSample, fmt);
            }
            sink.pushPlanarFloat(scratchL, scratchR, frames, fmt.sampleRate);
          } else {
            for (let i = 0; i < frames; i++)
              scratchL[i] = readSample(sharedBuf, i * frameBytes, fmt);
            sink.pushPlanarFloat(scratchL, null, frames, fmt.sampleRate);
          }
        }
        return sink.outIdx > 0;
      },
      close() {},
    };
  };
}
