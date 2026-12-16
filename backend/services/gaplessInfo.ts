import fs from "node:fs/promises";
import path from "node:path";

export type GaplessCodec = "fLaC" | "mp4a.40.2" | "alac" | "mp3";

export type GaplessInfo = {
  codec: GaplessCodec;
  sampleRate: number;
  // Counted in decoded output, so an MP3's includes the 529-sample decoder delay.
  delay: number;
  samples: number;
};

type Reader = (position: number, length: number) => Promise<Buffer>;
type Parser = (read: Reader, size: number) => Promise<GaplessInfo | null>;
type Box = { type: string; body: number; end: number };

const MP3_DECODER_DELAY = 529;
const MAX_MOOV_BYTES = 16 * 1024 ** 2;
const CACHE_LIMIT = 256;
const MPEG1_RATES = [44100, 48000, 32000];
const cache = new Map<string, Promise<GaplessInfo | null>>();

const positiveInteger = (value: number) => Number.isSafeInteger(value) && value > 0;

function info(codec: GaplessCodec, sampleRate: number, delay: number, samples: number) {
  if (!positiveInteger(sampleRate) || !Number.isSafeInteger(delay) || delay < 0) return null;
  return positiveInteger(samples) ? { codec, sampleRate, delay, samples } : null;
}

async function id3Size(read: Reader) {
  const header = await read(0, 10);
  if (header.length < 10 || header.toString("latin1", 0, 3) !== "ID3") return 0;
  const size =
    (header.readUInt8(6) << 21) |
    (header.readUInt8(7) << 14) |
    (header.readUInt8(8) << 7) |
    header.readUInt8(9);
  return 10 + size + (header.readUInt8(5) & 0x10 ? 10 : 0);
}

function firstFrame(head: Buffer) {
  for (let at = 0; at + 4 <= head.length; at += 1) {
    if (head.readUInt8(at) === 0xff && (head.readUInt8(at + 1) & 0xe0) === 0xe0) return at;
  }
  return -1;
}

function rateDivisor(version: number) {
  if (version === 3) return 1;
  return version === 2 ? 2 : 4;
}

function sideInfoBytes(mpeg1: boolean, mono: boolean) {
  if (mpeg1) return mono ? 17 : 32;
  return mono ? 9 : 17;
}

function mpegHeader(head: Buffer, at: number) {
  const version = (head.readUInt8(at + 1) >> 3) & 3;
  const layer = (head.readUInt8(at + 1) >> 1) & 3;
  const rate = MPEG1_RATES.at((head.readUInt8(at + 2) >> 2) & 3);
  if (version === 1 || layer !== 1 || rate === undefined) return null;
  const mpeg1 = version === 3;
  const mono = head.readUInt8(at + 3) >> 6 === 3;
  return {
    sampleRate: rate / rateDivisor(version),
    samplesPerFrame: mpeg1 ? 1152 : 576,
    tag: at + 4 + sideInfoBytes(mpeg1, mono),
  };
}

function lameTag(head: Buffer, tag: number) {
  if (tag + 12 > head.length) return null;
  if (!["Xing", "Info"].includes(head.toString("latin1", tag, tag + 4))) return null;
  const flags = head.readUInt32BE(tag + 4);
  if (!(flags & 1)) return null;
  const encoder = tag + 12 + (flags & 2 ? 4 : 0) + (flags & 4 ? 100 : 0) + (flags & 8 ? 4 : 0);
  if (encoder + 24 > head.length) return null;
  const name = head.toString("latin1", encoder, encoder + 9);
  if (!name.startsWith("LAME") && !name.startsWith("Lav")) return null;
  const fields = encoder + 21;
  return {
    frames: head.readUInt32BE(tag + 8),
    delay: (head.readUInt8(fields) << 4) | (head.readUInt8(fields + 1) >> 4),
    padding: ((head.readUInt8(fields + 1) & 0x0f) << 8) | head.readUInt8(fields + 2),
  };
}

async function mp3Info(read: Reader) {
  const head = await read(await id3Size(read), 4096);
  const at = firstFrame(head);
  const frame = at < 0 ? null : mpegHeader(head, at);
  const lame = frame && lameTag(head, frame.tag);
  if (!frame || !lame) return null;
  const samples = lame.frames * frame.samplesPerFrame - lame.delay - lame.padding;
  return info("mp3", frame.sampleRate, lame.delay + MP3_DECODER_DELAY, samples);
}

async function flacInfo(read: Reader) {
  const head = await read(await id3Size(read), 42);
  if (head.length < 42 || head.toString("latin1", 0, 4) !== "fLaC") return null;
  if ((head.readUInt8(4) & 0x7f) !== 0) return null;
  const streamInfo = 8;
  const sampleRate =
    (head.readUInt8(streamInfo + 10) << 12) |
    (head.readUInt8(streamInfo + 11) << 4) |
    (head.readUInt8(streamInfo + 12) >> 4);
  const total =
    (head.readUInt8(streamInfo + 13) & 0x0f) * 2 ** 32 + head.readUInt32BE(streamInfo + 14);
  return info("fLaC", sampleRate, 0, total);
}

function boxSize(buffer: Buffer, at: number, end: number) {
  const size = buffer.readUInt32BE(at);
  if (size === 1) return { size: Number(buffer.readBigUInt64BE(at + 8)), header: 16 };
  return { size: size === 0 ? end - at : size, header: 8 };
}

function* boxes(buffer: Buffer, start: number, end: number): Generator<Box> {
  for (let at = start; at + 8 <= end;) {
    const { size, header } = boxSize(buffer, at, end);
    if (size < header || at + size > end) return;
    yield { type: buffer.toString("latin1", at + 4, at + 8), body: at + header, end: at + size };
    at += size;
  }
}

function first(list: Iterable<Box>) {
  for (const box of list) return box;
  return undefined;
}

function child(buffer: Buffer, parent: Box | undefined, type: string, offset = 0) {
  if (!parent) return undefined;
  for (const box of boxes(buffer, parent.body + offset, parent.end)) {
    if (box.type === type) return box;
  }
  return undefined;
}

function descend(buffer: Buffer, parent: Box | undefined, ...types: string[]) {
  let box = parent;
  for (const type of types) box = child(buffer, box, type);
  return box;
}

function timescale(buffer: Buffer, box: Box | undefined) {
  if (!box) return 0;
  return buffer.readUInt32BE(box.body + (buffer.readUInt8(box.body) === 1 ? 20 : 12));
}

function editList(buffer: Buffer, elst: Box | undefined) {
  if (!elst) return null;
  const v1 = buffer.readUInt8(elst.body) === 1;
  const entry = v1 ? 20 : 12;
  const count = buffer.readUInt32BE(elst.body + 4);
  for (let index = 0, at = elst.body + 8; index < count && at + entry <= elst.end; index += 1) {
    const duration = v1 ? Number(buffer.readBigUInt64BE(at)) : buffer.readUInt32BE(at);
    const mediaTime = v1 ? Number(buffer.readBigInt64BE(at + 8)) : buffer.readInt32BE(at + 4);
    if (mediaTime >= 0) return { duration, mediaTime };
    at += entry;
  }
  return null;
}

function descriptor(buffer: Buffer, at: number, end: number) {
  if (at >= end) return null;
  let length = 0;
  let cursor = at + 1;
  for (let index = 0; index < 4 && cursor < end; index += 1) {
    const byte = buffer.readUInt8(cursor);
    cursor += 1;
    length = (length << 7) | (byte & 0x7f);
    if (!(byte & 0x80)) break;
  }
  return { tag: buffer.readUInt8(at), body: cursor, end: Math.min(end, cursor + length) };
}

function aacLowComplexity(buffer: Buffer, esds: Box | undefined) {
  const es = esds && descriptor(buffer, esds.body + 4, esds.end);
  if (es?.tag !== 3) return false;
  const flags = buffer.readUInt8(es.body + 2);
  let at = es.body + 3;
  if (flags & 0x80) at += 2;
  if (flags & 0x40) at += 1 + buffer.readUInt8(at);
  if (flags & 0x20) at += 2;
  const config = descriptor(buffer, at, es.end);
  if (config?.tag !== 4 || buffer.readUInt8(config.body) !== 0x40) return false;
  const specific = descriptor(buffer, config.body + 13, config.end);
  return specific?.tag === 5 && buffer.readUInt8(specific.body) >> 3 === 2;
}

function iTunSMPB(buffer: Buffer, moov: Box) {
  const meta = descend(buffer, moov, "udta", "meta");
  if (!meta) return null;
  const fullBox = buffer.toString("latin1", meta.body + 8, meta.body + 12) === "hdlr";
  const ilst = child(buffer, meta, "ilst", fullBox ? 4 : 0);
  if (!ilst) return null;
  for (const item of boxes(buffer, ilst.body, ilst.end)) {
    const name = item.type === "----" ? child(buffer, item, "name") : undefined;
    if (!name || buffer.toString("latin1", name.body + 4, name.end) !== "iTunSMPB") continue;
    const data = child(buffer, item, "data");
    return data ? smpbFields(buffer.toString("latin1", data.body + 8, data.end)) : null;
  }
  return null;
}

// " 00000000 <delay> <padding> <samples> ...", in hex.
function smpbFields(text: string) {
  const fields = text.trim().split(/\s+/);
  const delay = Number.parseInt(fields[1] ?? "", 16);
  const samples = Number.parseInt(fields[3] ?? "", 16);
  return Number.isFinite(delay) && Number.isFinite(samples) ? { delay, samples } : null;
}

function audioTrack(buffer: Buffer, moov: Box) {
  for (const trak of boxes(buffer, moov.body, moov.end)) {
    const hdlr = trak.type === "trak" ? descend(buffer, trak, "mdia", "hdlr") : undefined;
    if (hdlr && buffer.toString("latin1", hdlr.body + 8, hdlr.body + 12) === "soun") return trak;
  }
  return undefined;
}

const SOUND_DESCRIPTION_EXTRA = new Map([
  [1, 16],
  [2, 36],
]);

function sampleEntryCodec(buffer: Buffer, entry: Box) {
  const version = buffer.readUInt16BE(entry.body + 8);
  const children = {
    ...entry,
    body: entry.body + 28 + (SOUND_DESCRIPTION_EXTRA.get(version) ?? 0),
  };
  const rate = version === 2 ? 0 : buffer.readUInt16BE(entry.body + 24);
  if (entry.type === "mp4a") {
    return aacLowComplexity(buffer, child(buffer, children, "esds"))
      ? { codec: "mp4a.40.2" as const, rate }
      : null;
  }
  if (entry.type !== "alac") return null;
  const config = child(buffer, children, "alac");
  const configRate =
    config && config.body + 28 <= config.end ? buffer.readUInt32BE(config.body + 24) : 0;
  return { codec: "alac" as const, rate: configRate || rate };
}

function sampleCount(buffer: Buffer, stts: Box | undefined) {
  if (!stts) return 0;
  const count = buffer.readUInt32BE(stts.body + 4);
  let total = 0;
  for (let index = 0, at = stts.body + 8; index < count && at + 8 <= stts.end; index += 1) {
    total += buffer.readUInt32BE(at) * buffer.readUInt32BE(at + 4);
    at += 8;
  }
  return total;
}

function mp4Track(buffer: Buffer, moov: Box) {
  const trak = audioTrack(buffer, moov);
  const stbl = descend(buffer, trak, "mdia", "minf", "stbl");
  const stsd = child(buffer, stbl, "stsd");
  const entry = stsd && first(boxes(buffer, stsd.body + 8, stsd.end));
  const sample = entry && sampleEntryCodec(buffer, entry);
  if (!sample) return null;
  const mediaScale = timescale(buffer, descend(buffer, trak, "mdia", "mdhd"));
  // The sample entry has only 16 bits for the rate, so above 65535 Hz muxers write a
  // wrapped or halved value there. The media timescale carries the real rate.
  const highRate = mediaScale > 0xffff;
  return {
    codec: sample.codec,
    sampleRate: !sample.rate || highRate ? mediaScale : sample.rate,
    mediaScale,
    movieScale: timescale(buffer, child(buffer, moov, "mvhd")),
    edit: editList(buffer, descend(buffer, trak, "edts", "elst")),
    total: sampleCount(buffer, child(buffer, stbl, "stts")),
  };
}

async function readMoov(read: Reader, size: number) {
  for (let at = 0; at + 8 <= size;) {
    const header = await read(at, 16);
    if (header.length < 8) return null;
    const box = boxSize(header, 0, size - at);
    if (box.size < box.header) return null;
    if (header.toString("latin1", 4, 8) === "moov") {
      return box.size > MAX_MOOV_BYTES ? null : read(at, box.size);
    }
    at += box.size;
  }
  return null;
}

type Mp4Track = NonNullable<ReturnType<typeof mp4Track>>;

function trimming(buffer: Buffer, moov: Box, track: Mp4Track) {
  if (track.edit) {
    const { duration, mediaTime } = track.edit;
    const length =
      duration > 0 && track.movieScale
        ? Math.round((duration * track.mediaScale) / track.movieScale)
        : track.total - mediaTime;
    return { delay: mediaTime, samples: length };
  }
  const smpb = iTunSMPB(buffer, moov);
  if (smpb) {
    const scale = track.mediaScale / track.sampleRate;
    return { delay: Math.round(smpb.delay * scale), samples: Math.round(smpb.samples * scale) };
  }
  return track.codec === "alac" ? { delay: 0, samples: track.total } : null;
}

async function mp4Info(read: Reader, size: number) {
  const moov = await readMoov(read, size);
  const root = moov ? first(boxes(moov, 0, moov.length)) : undefined;
  if (!moov || root?.type !== "moov") return null;
  const track = mp4Track(moov, root);
  if (!track?.mediaScale || track.total === 0) return null;
  const trim = trimming(moov, root, track);
  if (!trim) return null;
  const toRate = (value: number) => Math.round((value * track.sampleRate) / track.mediaScale);
  return info(track.codec, track.sampleRate, toRate(trim.delay), toRate(trim.samples));
}

const PARSERS = new Map<string, Parser>([
  [".mp3", mp3Info],
  [".flac", flacInfo],
  [".m4a", mp4Info],
  [".mp4", mp4Info],
  [".m4b", mp4Info],
]);

async function readInfo(filePath: string, size: number) {
  const parse = PARSERS.get(path.extname(filePath).toLowerCase());
  if (!parse) return null;
  const handle = await fs.open(filePath, "r");
  try {
    const read: Reader = async (position, length) => {
      const buffer = Buffer.alloc(Math.max(0, Math.min(length, size - position)));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      return buffer.subarray(0, bytesRead);
    };
    return await parse(read, size);
  } finally {
    await handle.close();
  }
}

export async function gaplessInfo(filePath: string): Promise<GaplessInfo | null> {
  const stat = await fs.stat(filePath).catch(() => null);
  if (!stat?.isFile()) return null;
  const key = `${filePath}\0${stat.size}\0${stat.mtimeMs}`;
  const cached = cache.get(key);
  if (cached) return cached;
  const next = readInfo(filePath, stat.size).catch(() => null);
  cache.set(key, next);
  const oldest = cache.keys().next();
  if (cache.size > CACHE_LIMIT && !oldest.done) cache.delete(oldest.value);
  return next;
}
