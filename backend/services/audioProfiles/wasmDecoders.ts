import { readExact } from "./readExact.ts";
import { ANALYSIS_RATE, type DecodeSession, type PcmSink } from "./pcmResampler.ts";

const MP3_BITRATES_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MP3_BITRATES_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MP3_RATES = [
  [11_025, 12_000, 8_000, 0],
  [0, 0, 0, 0],
  [22_050, 24_000, 16_000, 0],
  [44_100, 48_000, 32_000, 0],
];
const u8 = (a: Uint8Array, i: number) => a[i] ?? 0;

// Keep decoder chunks independent of the requested window so resampling stays aligned.
function decodeChunkBytes(bytesPerSec: number, maxBytes: number) {
  return Math.max(8192, Math.min(maxBytes, Math.ceil(bytesPerSec * 2.1)));
}

function mpegHeaderVersion(buf: Uint8Array, pos: number, end: number) {
  if (pos + 4 > end) return -1;
  const b1 = u8(buf, pos + 1);
  if (u8(buf, pos) !== 0xff || (b1 & 0xe0) !== 0xe0 || ((b1 >>> 1) & 3) !== 1) return -1;
  const ver = (b1 >>> 3) & 3;
  return ver === 1 ? -1 : ver;
}

function mpegFrameLength(buf: Uint8Array, pos: number, end: number) {
  const ver = mpegHeaderVersion(buf, pos, end);
  if (ver < 0) return 0;
  const b2 = u8(buf, pos + 2);
  const br = (ver === 3 ? MP3_BITRATES_V1 : MP3_BITRATES_V2)[b2 >>> 4] ?? 0;
  const sr = MP3_RATES[ver]?.[(b2 >>> 2) & 3] ?? 0;
  if (!br || !sr) return 0;
  return Math.floor(((ver === 3 ? 144_000 : 72_000) * br) / sr) + ((b2 >>> 1) & 1);
}

const OPUS_SILENCE = new Uint8Array([0xf8, 0xff, 0xfe]);

function findMpegSync(buf: Uint8Array, len: number) {
  const limit = Math.min(len - 8, 16_384);
  for (let i = 0; i < limit; i++) {
    const first = mpegFrameLength(buf, i, len);
    if (first > 0 && i + first + 4 <= len && mpegFrameLength(buf, i + first, len) > 0) return i;
  }
  return 0;
}

function alignMpegEnd(buf: Uint8Array, start: number, end: number) {
  let pos = start;
  while (pos + 4 <= end) {
    const frame = mpegFrameLength(buf, pos, end);
    if (frame <= 0 || pos + frame > end) break;
    pos += frame;
  }
  return pos > start ? pos : end;
}

function skipId3v2(fd: number, fileSize: number, hdr: Buffer) {
  if (readExact(fd, hdr, 10, 0) < 10) return 0;
  if (hdr[0] !== 0x49 || hdr[1] !== 0x44 || hdr[2] !== 0x33) return 0;
  const size =
    (((hdr[6] ?? 0) & 0x7f) << 21) |
    (((hdr[7] ?? 0) & 0x7f) << 14) |
    (((hdr[8] ?? 0) & 0x7f) << 7) |
    ((hdr[9] ?? 0) & 0x7f);
  const footer = ((hdr[5] ?? 0) & 0x10) !== 0 ? 10 : 0;
  return Math.min(fileSize, 10 + size + footer);
}

function findXingOffset(
  fd: number,
  audioStart: number,
  audioBytes: number,
  frac: number,
  probe: Buffer,
) {
  const want = Math.min(probe.length, audioBytes);
  const n = readExact(fd, probe, want, audioStart);
  if (n < 160) return -1;
  for (let i = 4; i < n - 120; i++) {
    const tag = probe.toString("latin1", i, i + 4);
    if (tag !== "Xing" && tag !== "Info") continue;
    const flags = probe.readUInt32BE(i + 4);
    if ((flags & 4) === 0) return -1;
    let tocOff = i + 8;
    if (flags & 1) tocOff += 4;
    if (flags & 2) tocOff += 4;
    if (tocOff + 100 > n) return -1;
    const idx = Math.min(99, Math.max(0, Math.floor(frac * 100)));
    const entry = probe[tocOff + idx] ?? 0;
    return audioStart + Math.floor((entry / 256) * audioBytes);
  }
  return -1;
}

function isOggMagic(buf: Uint8Array, pos: number) {
  return (
    buf[pos] === 0x4f && buf[pos + 1] === 0x67 && buf[pos + 2] === 0x67 && buf[pos + 3] === 0x53
  );
}

function oggPageSize(buf: Uint8Array, pos: number, end: number) {
  if (pos + 27 > end || !isOggMagic(buf, pos)) return null;
  const segCount = buf[pos + 26] ?? 0;
  if (pos + 27 + segCount > end) return null;
  let bodyLen = 0;
  for (let i = 0; i < segCount; i++) bodyLen += buf[pos + 27 + i] ?? 0;
  const total = 27 + segCount + bodyLen;
  if (pos + total > end) return null;
  return { segCount, bodyStart: pos + 27 + segCount, bodyLen, total };
}

function readOggPageHeader(fd: number, offset: number, fileSize: number, scratch: Buffer) {
  const want = Math.min(282, fileSize - offset);
  if (want < 27 || readExact(fd, scratch, want, offset) < 27) return null;
  if (!isOggMagic(scratch, 0)) return null;
  const segCount = scratch[26] ?? 0;
  if (27 + segCount > want) return null;
  let bodyLen = 0;
  for (let i = 0; i < segCount; i++) bodyLen += scratch[27 + i] ?? 0;
  const gpLow = scratch.readUInt32LE(6);
  const gpHigh = scratch.readUInt32LE(10);
  return {
    granuleZero: gpLow === 0 && gpHigh === 0,
    bodyStart: 27 + segCount,
    bodyLen,
    total: 27 + segCount + bodyLen,
  };
}

function parseOpusHeader(fd: number, fileSize: number, scratch: Buffer, head: Buffer) {
  const first = readOggPageHeader(fd, 0, fileSize, scratch);
  if (!first || first.bodyLen < 19) return null;
  if (readExact(fd, head, Math.min(head.length, first.bodyLen), first.bodyStart) < 19) return null;
  if (head.toString("latin1", 0, 8) !== "OpusHead") return null;
  const channels = head[9] ?? 0;
  if (channels < 1 || channels > 2) return null;
  let pos = first.total;
  for (let pages = 0; pages < 128 && pos < fileSize; pages++) {
    const pg = readOggPageHeader(fd, pos, fileSize, scratch);
    if (!pg) return null;
    if (!pg.granuleZero) break;
    pos += pg.total;
  }
  return { channels, audioStart: pos };
}

function collectPagePackets(
  buf: Uint8Array,
  pos: number,
  page: { segCount: number; bodyStart: number },
  parts: Uint8Array[],
  packets: Uint8Array[],
  maxPackets: number,
) {
  let segOff = page.bodyStart;
  let curParts = parts;
  for (let i = 0; i < page.segCount && packets.length < maxPackets; i++) {
    const l = u8(buf, pos + 27 + i);
    curParts.push(buf.subarray(segOff, segOff + l));
    segOff += l;
    if (l < 255) {
      packets.push(
        curParts.length === 1 ? (curParts[0] ?? new Uint8Array(0)) : Buffer.concat(curParts),
      );
      curParts = [];
    }
  }
  return curParts;
}

function extractOggPackets(buf: Uint8Array, len: number, maxPackets: number) {
  const packets: Uint8Array[] = [];
  let pos = 0;
  let synced = false;
  let parts: Uint8Array[] = [];
  while (pos + 27 <= len && packets.length < maxPackets) {
    if (!isOggMagic(buf, pos)) {
      pos++;
      continue;
    }
    const page = oggPageSize(buf, pos, len);
    if (!page) break;
    if (!synced) {
      if ((u8(buf, pos + 5) & 1) !== 0) {
        pos += page.total;
        continue;
      }
      synced = true;
    }
    parts = collectPagePackets(buf, pos, page, parts, packets, maxPackets);
    pos += page.total;
  }
  return packets;
}

function readVorbisHeaders(fd: number, fileSize: number, scratch: Buffer) {
  let pos = 0;
  for (let pages = 0; pages < 64 && pos < fileSize; pages++) {
    const pg = readOggPageHeader(fd, pos, fileSize, scratch);
    if (!pg) return null;
    if (!pg.granuleZero) break;
    pos += pg.total;
    if (pos > 262_144) return null;
  }
  if (pos === 0 || pos >= fileSize) return null;
  const headerBytes = Buffer.allocUnsafe(pos);
  if (readExact(fd, headerBytes, pos, 0) < pos) return null;
  return { headerBytes, audioStart: pos };
}

function findFirstOggPage(buf: Uint8Array, len: number) {
  for (let i = 0; i + 27 < len; i++) {
    if (isOggMagic(buf, i) && ((buf[i + 5] ?? 0) & 1) === 0) return i;
  }
  return -1;
}

function findFlacAudio(fd: number, fileSize: number) {
  const header = Buffer.allocUnsafe(42);
  if (readExact(fd, header, 42, 0) < 42 || header.toString("latin1", 0, 4) !== "fLaC") return -1;
  const channels = ((u8(header, 20) >>> 1) & 7) + 1;
  if (channels > 2) return -1;
  let pos = 4;
  let last = false;
  while (!last) {
    if (pos >= fileSize || readExact(fd, header, 4, pos) < 4) return -1;
    last = (u8(header, 0) & 0x80) !== 0;
    pos += 4 + header.readUIntBE(1, 3);
  }
  return pos;
}

// Extra header bytes, by block size and sample rate code.
const FLAC_BLOCK_SIZE_BYTES: Record<number, number> = { 6: 1, 7: 2 };
const FLAC_RATE_BYTES: Record<number, number> = { 12: 1, 13: 2, 14: 2 };

// The frame or sample number in a frame header, or -1 if this isn't one. A
// header ends with a checksum of itself, so a real one always sums to zero.
function flacFrameNumber(buf: Buffer, start: number, end: number) {
  const blockSize = u8(buf, start + 2) >>> 4;
  const rate = u8(buf, start + 2) & 0x0f;
  const lead = u8(buf, start + 4);
  const numberBytes = Math.max(1, Math.clz32(~(lead << 24)));
  const blockSizeBytes = FLAC_BLOCK_SIZE_BYTES[blockSize] ?? 0;
  const rateBytes = FLAC_RATE_BYTES[rate] ?? 0;
  const headerEnd = start + 5 + numberBytes + blockSizeBytes + rateBytes;
  if (headerEnd > end) return -1;
  let crc = 0;
  for (let i = start; i < headerEnd; i++) {
    crc ^= u8(buf, i);
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ (crc & 0x80 ? 0x07 : 0)) & 0xff;
  }
  if (crc !== 0) return -1;
  let number = numberBytes === 1 ? lead : lead & (0x7f >>> numberBytes);
  for (let i = 1; i < numberBytes; i++) number = number * 64 + (u8(buf, start + 4 + i) & 0x3f);
  return number;
}

const matchesFlacFrame = (buf: Buffer, at: number, first: Uint8Array) =>
  buf[at + 1] === first[1] &&
  (u8(buf, at + 2) & 0x0f) === (u8(first, 2) & 0x0f) &&
  (u8(buf, at + 3) & 0x0f) === (u8(first, 3) & 0x0f);

const MAX_FLAC_FRAME_BYTES = 131_072;

// Audio can contain bytes that pass for a header, and splitting a frame there
// would lose it. The real next frame has the next number, so any other header
// only counts when that one is missing.
function findFlacFrame(
  buf: Buffer,
  start: number,
  end: number,
  first: Uint8Array,
  previous: number,
) {
  // Frames of varying length are numbered by sample, up to 65,535 apart.
  const step = (u8(first, 1) & 1) !== 0 ? 65_535 : 1;
  let fallback = { at: -1, number: -1, next: false };
  for (let i = buf.indexOf(0xff, start); i >= 0 && i + 4 <= end; i = buf.indexOf(0xff, i + 1)) {
    if (fallback.at >= 0 && i - start > MAX_FLAC_FRAME_BYTES) break;
    const number = matchesFlacFrame(buf, i, first) ? flacFrameNumber(buf, i, end) : -1;
    if (number < 0) continue;
    const next = previous < 0 || (number > previous && number <= previous + step);
    if (next) return { at: i, number, next };
    if (fallback.at < 0) fallback = { at: i, number, next };
  }
  return fallback;
}

export function createWasmDecoders(sharedBuf: Buffer) {
  const id3Hdr = Buffer.allocUnsafe(10);
  const xingProbe = Buffer.allocUnsafe(4096);
  const oggScratch = Buffer.allocUnsafe(300);
  const opusHead = Buffer.allocUnsafe(64);
  let flacPromise: Promise<import("@wasm-audio-decoders/flac").FLACDecoder> | null = null;
  let mp3Promise: Promise<import("mpg123-decoder").MPEGDecoder> | null = null;
  let mp3Dirty = false;
  let opus2Promise: Promise<import("opus-decoder").OpusDecoder<16000>> | null = null;
  let opus1Promise: Promise<import("opus-decoder").OpusDecoder<16000>> | null = null;
  let vorbisPromise: Promise<import("@wasm-audio-decoders/ogg-vorbis").OggVorbisDecoder> | null =
    null;

  function getFlac() {
    flacPromise ??= import("@wasm-audio-decoders/flac").then(async ({ FLACDecoder }) => {
      const dec = new FLACDecoder();
      await dec.ready;
      return dec;
    });
    return flacPromise;
  }

  function getMp3() {
    mp3Promise ??= import("mpg123-decoder").then(async ({ MPEGDecoder }) => {
      const dec = new MPEGDecoder({ enableGapless: false });
      await dec.ready;
      return dec;
    });
    return mp3Promise;
  }

  function getOpus(channels: 1 | 2) {
    if (channels === 1) {
      opus1Promise ??= import("opus-decoder").then(async ({ OpusDecoder }) => {
        const dec = new OpusDecoder({ sampleRate: ANALYSIS_RATE, channels: 1 });
        await dec.ready;
        return dec;
      });
      return opus1Promise;
    }
    opus2Promise ??= import("opus-decoder").then(async ({ OpusDecoder }) => {
      const dec = new OpusDecoder({ sampleRate: ANALYSIS_RATE, channels: 2 });
      await dec.ready;
      return dec;
    });
    return opus2Promise;
  }

  function getVorbis() {
    vorbisPromise ??= import("@wasm-audio-decoders/ogg-vorbis").then(
      async ({ OggVorbisDecoder }) => {
        const dec = new OggVorbisDecoder();
        await dec.ready;
        return dec;
      },
    );
    return vorbisPromise;
  }

  async function openFlac(
    fd: number,
    fileSize: number,
    startSec: number,
    durationSec: number,
    sink: PcmSink,
  ): Promise<DecodeSession | null> {
    const audioStart = findFlacAudio(fd, fileSize);
    const firstFrame = Buffer.allocUnsafe(4);
    if (audioStart < 0 || readExact(fd, firstFrame, 4, audioStart) < 4) return null;
    const frac = startSec > 0 && durationSec > 0 ? Math.min(0.85, startSec / durationSec) : 0;
    let filePos = audioStart + Math.floor((fileSize - audioStart) * frac);
    let pos = 0;
    let bufLen = 0;
    let frameNumber = -1;

    function refill() {
      if (filePos >= fileSize) return false;
      sharedBuf.copyWithin(0, pos, bufLen);
      bufLen -= pos;
      pos = 0;
      const want = Math.min(sharedBuf.length - bufLen, 262_144, fileSize - filePos);
      const n = want > 0 ? readExact(fd, sharedBuf.subarray(bufLen), want, filePos) : 0;
      filePos += n;
      bufLen += n;
      return n > 0;
    }

    // The decoder returns one frame for each buffer it gets, so each must hold exactly one.
    function nextFrames() {
      const frames: Buffer[] = [];
      const batchEnd = pos + 65_536;
      while (pos < batchEnd) {
        const found = findFlacFrame(sharedBuf, pos + 4, bufLen, firstFrame, frameNumber);
        // The next frame may not be read yet. Refilling moves the ones already found.
        if (!found.next && (found.at < 0 || bufLen - pos < MAX_FLAC_FRAME_BYTES)) {
          if (frames.length > 0) break;
          if (refill()) continue;
        }
        const end = found.at < 0 ? bufLen : found.at;
        if (end > pos) frames.push(sharedBuf.subarray(pos, end));
        pos = end;
        frameNumber = found.number;
        if (found.at < 0) break;
      }
      return frames;
    }

    refill();
    const start = findFlacFrame(sharedBuf, 0, bufLen, firstFrame, -1);
    if (start.at < 0) return null;
    pos = start.at;
    frameNumber = start.number;
    const dec = await getFlac();
    await dec.reset();

    return {
      async fillTo(targetSamples: number) {
        sink.setTarget(targetSamples);
        while (!sink.done()) {
          const frames = nextFrames();
          if (!frames.length) break;
          let out = await dec.decodeFrames(frames);
          // A damaged frame can leave the decoder silent, with no error, until it's reset.
          if (out.samplesDecoded <= 0) {
            await dec.reset();
            out = await dec.decodeFrames(frames);
          }
          const left = out.channelData[0];
          if (!left || out.samplesDecoded <= 0) continue;
          sink.pushPlanarFloat(
            left,
            out.channelData[1] ?? null,
            out.samplesDecoded,
            out.sampleRate,
          );
        }
        return sink.outIdx > 0;
      },
      close() {},
    };
  }

  async function openMp3(
    fd: number,
    fileSize: number,
    startSec: number,
    durationSec: number,
    sink: PcmSink,
  ): Promise<DecodeSession | null> {
    const audioStart = skipId3v2(fd, fileSize, id3Hdr);
    const audioBytes = fileSize - audioStart;
    if (audioBytes < 256) return null;
    const frac = startSec > 0 && durationSec > 0 ? Math.min(0.85, startSec / durationSec) : 0;
    const xingOff = frac > 0 ? findXingOffset(fd, audioStart, audioBytes, frac, xingProbe) : -1;
    let filePos = xingOff >= 0 ? xingOff : audioStart + Math.floor(audioBytes * frac);
    const bytesPerSec = durationSec > 0 ? audioBytes / durationSec : 40_000;
    const chunkBytes = decodeChunkBytes(bytesPerSec, 98_304);
    const initialLen = Math.min(
      sharedBuf.length,
      fileSize - filePos,
      Math.max(131_072, Math.ceil(bytesPerSec * 19)),
    );
    let rawLen = readExact(fd, sharedBuf, initialLen, filePos);
    filePos += rawLen;
    if (rawLen < 64) return null;
    let pos = findMpegSync(sharedBuf, rawLen);
    let bufLen = alignMpegEnd(sharedBuf, pos, rawLen);

    const dec = await getMp3();
    if (mp3Dirty) {
      await dec.reset();
      mp3Dirty = false;
    }
    let skipWarmup = 2304;

    function refillMp3() {
      if (filePos >= fileSize) return false;
      const want = Math.min(sharedBuf.length, 262_144, fileSize - filePos);
      rawLen = readExact(fd, sharedBuf, want, filePos);
      filePos += rawLen;
      if (rawLen === 0) return false;
      pos = findMpegSync(sharedBuf, rawLen);
      bufLen = alignMpegEnd(sharedBuf, pos, rawLen);
      return pos < bufLen;
    }

    function pushDecodedMp3(out: ReturnType<typeof dec.decode>) {
      if (out.samplesDecoded <= 0 || out.sampleRate <= 0) return;
      const left = out.channelData[0];
      if (!left) return;
      const drop = Math.min(skipWarmup, out.samplesDecoded);
      skipWarmup -= drop;
      const usable = out.samplesDecoded - drop;
      if (usable <= 0) return;
      const right = out.channelData[1] ?? null;
      sink.pushPlanarFloat(
        drop ? left.subarray(drop) : left,
        right && drop ? right.subarray(drop) : right,
        usable,
        out.sampleRate,
      );
    }

    return {
      fillTo(targetSamples: number) {
        sink.setTarget(targetSamples);
        while (!sink.done()) {
          if (pos >= bufLen && !refillMp3()) break;
          const end = alignMpegEnd(sharedBuf, pos, Math.min(bufLen, pos + chunkBytes));
          const out = dec.decode(sharedBuf.subarray(pos, end));
          pos = end;
          if (out.errors.length > 0) mp3Dirty = true;
          pushDecodedMp3(out);
        }
        return sink.outIdx > 0;
      },
      close() {},
    };
  }

  async function openOpus(
    fd: number,
    fileSize: number,
    startSec: number,
    durationSec: number,
    sink: PcmSink,
  ): Promise<DecodeSession | null> {
    const info = parseOpusHeader(fd, fileSize, oggScratch, opusHead);
    if (!info) return null;
    const audioBytes = fileSize - info.audioStart;
    if (audioBytes < 64) return null;
    const frac = startSec > 0 && durationSec > 0 ? Math.min(0.85, startSec / durationSec) : 0;
    let filePos = info.audioStart + Math.floor(audioBytes * frac);
    const bytesPerSec = durationSec > 0 ? audioBytes / durationSec : 28_000;
    const readLen = Math.min(
      sharedBuf.length,
      fileSize - filePos,
      Math.max(131_072, Math.ceil(bytesPerSec * 18)),
    );
    const n = readExact(fd, sharedBuf, readLen, filePos);
    filePos += n;
    let curPackets = extractOggPackets(sharedBuf, n, 850);
    if (curPackets.length < 4) return null;

    const dec = await getOpus(info.channels === 1 ? 1 : 2);
    dec.decodeFrame(OPUS_SILENCE);
    dec.decodeFrame(OPUS_SILENCE);
    let pktIdx = 0;

    return {
      fillTo(targetSamples: number) {
        sink.setTarget(targetSamples);
        while (!sink.done()) {
          if (pktIdx >= curPackets.length) {
            if (filePos >= fileSize) break;
            const more = readExact(
              fd,
              sharedBuf,
              Math.min(sharedBuf.length, 262_144, fileSize - filePos),
              filePos,
            );
            if (more <= 0) break;
            filePos += more;
            curPackets = extractOggPackets(sharedBuf, more, 400);
            pktIdx = 0;
            if (!curPackets.length) break;
          }
          const remSec = (targetSamples - sink.outIdx) / ANALYSIS_RATE;
          const wantPkts = Math.max(4, Math.min(120, Math.ceil(remSec / 0.02) + 2));
          const batch = curPackets.slice(pktIdx, pktIdx + wantPkts);
          pktIdx += batch.length;
          const out = dec.decodeFrames(batch);
          if (out.samplesDecoded > 0) {
            const left = out.channelData[0];
            if (!left) continue;
            sink.pushPlanarFloat(
              left,
              out.channelData[1] ?? null,
              out.samplesDecoded,
              ANALYSIS_RATE,
            );
          }
        }
        return sink.outIdx > 0;
      },
      close() {},
    };
  }

  async function openVorbis(
    fd: number,
    fileSize: number,
    startSec: number,
    durationSec: number,
    sink: PcmSink,
  ): Promise<DecodeSession | null> {
    const headers = readVorbisHeaders(fd, fileSize, oggScratch);
    if (!headers) return null;
    const audioBytes = fileSize - headers.audioStart;
    if (audioBytes < 128) return null;
    const frac = startSec > 0 && durationSec > 0 ? Math.min(0.85, startSec / durationSec) : 0;
    let filePos = headers.audioStart + Math.floor(audioBytes * frac);
    const bytesPerSec = durationSec > 0 ? audioBytes / durationSec : 24_000;
    const chunkBytes = decodeChunkBytes(bytesPerSec, 65_536);
    const readLen = Math.min(
      sharedBuf.length,
      fileSize - filePos,
      Math.max(131_072, Math.ceil(bytesPerSec * 18)),
    );
    let bufLen = readExact(fd, sharedBuf, readLen, filePos);
    filePos += bufLen;
    const startOff = findFirstOggPage(sharedBuf, bufLen);
    if (startOff < 0) return null;

    const dec = await getVorbis();
    await dec.reset();
    await dec.decode(headers.headerBytes);
    let pos = startOff;

    return {
      async fillTo(targetSamples: number) {
        sink.setTarget(targetSamples);
        while (!sink.done()) {
          if (pos >= bufLen) {
            if (filePos >= fileSize) break;
            bufLen = readExact(
              fd,
              sharedBuf,
              Math.min(sharedBuf.length, 262_144, fileSize - filePos),
              filePos,
            );
            filePos += bufLen;
            pos = 0;
            if (bufLen === 0) break;
          }
          const end = Math.min(bufLen, pos + chunkBytes);
          const out = await dec.decode(sharedBuf.subarray(pos, end));
          pos = end;
          if (out.samplesDecoded > 0 && out.sampleRate > 0) {
            const left = out.channelData[0];
            if (!left) continue;
            sink.pushPlanarFloat(
              left,
              out.channelData[1] ?? null,
              out.samplesDecoded,
              out.sampleRate,
            );
          }
        }
        return sink.outIdx > 0;
      },
      close() {},
    };
  }

  async function free() {
    if (flacPromise) (await flacPromise).free();
    if (mp3Promise) (await mp3Promise).free();
    if (opus2Promise) (await opus2Promise).free();
    if (opus1Promise) (await opus1Promise).free();
    if (vorbisPromise) (await vorbisPromise).free();
  }

  return { openFlac, openMp3, openOpus, openVorbis, free };
}
