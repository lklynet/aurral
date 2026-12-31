type Range = { start: number; end: number };
type Box = Range & { type: string; at: number };

export function* boxesIn(data: Buffer, { start, end }: Range): Generator<Box> {
  for (let at = start; at + 8 <= end;) {
    const size = data.readUInt32BE(at);
    if (size < 8) return;
    const type = data.toString("latin1", at + 4, at + 8);
    yield { type, at, start: at + 8, end: Math.min(at + size, end) };
    at += size;
  }
}

export const findBox = (data: Buffer, parent: Range | undefined, ...path: string[]) =>
  path.reduce<Range | undefined>(
    (range, type) => range && boxesIn(data, range).find((box) => box.type === type),
    parent,
  );

function box(type: string, ...parts: Uint8Array[]): Buffer<ArrayBuffer> {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + parts.reduce((total, part) => total + part.length, 0));
  head.write(type, 4, "latin1");
  return Buffer.concat([head, ...parts]);
}

const numbers = (values: number[]) => {
  const bytes = Buffer.alloc(values.length * 4);
  for (const [index, value] of values.entries()) bytes.writeUInt32BE(value, index * 4);
  return bytes;
};

/** Pairs of how many times in a row a value comes up, and the value. */
function runs(values: number[]) {
  const found: [count: number, value: number][] = [];
  for (const value of values) {
    const last = found.at(-1);
    if (last?.[1] === value) last[0]++;
    else found.push([1, value]);
  }
  return found;
}

type Defaults = { duration: number; size: number };
type Fragment = { sizes: number[]; durations: number[]; audio: Buffer };

function only(data: Buffer, parent: Range, type: string) {
  const [found, second] = [...boxesIn(data, parent)].filter((child) => child.type === type);
  if (!found || second) throw new Error(`Expected one ${type}`);
  return found;
}

const numbersFrom = (data: Buffer, at: number) => () => data.readUInt32BE((at += 4) - 4);

function fragmentDefaults(data: Buffer, tfhd: Box, track: Defaults): Defaults {
  const next = numbersFrom(data, tfhd.start);
  const has = next();
  next();
  if (has & 0x1) throw new Error("Unsupported offsets");
  if (has & 0x2) next();
  return { duration: has & 0x8 ? next() : track.duration, size: has & 0x10 ? next() : track.size };
}

/** Reads one `moof`, whose `trun` lists each sample's size and length. */
function readFragment(data: Buffer, moof: Box, track: Defaults): Fragment {
  const traf = only(data, moof, "traf");
  const { duration, size } = fragmentDefaults(data, only(data, traf, "tfhd"), track);
  const next = numbersFrom(data, only(data, traf, "trun").start);
  const has = next();
  const count = next();
  if (!(has & 0x1)) throw new Error("Unsupported offsets");
  const start = moof.at + next();
  if (has & 0x4) next();
  const sizes: number[] = [];
  const durations: number[] = [];
  for (let sample = 0; sample < count; sample++) {
    durations.push(has & 0x100 ? next() : duration);
    sizes.push(has & 0x200 ? next() : size);
    if (has & 0x400) next();
    if (has & 0x800) next();
  }
  const end = start + sizes.reduce((sum, one) => sum + one, 0);
  if (end > data.length) throw new Error("Incomplete fragment");
  return { sizes, durations, audio: data.subarray(start, end) };
}

function sampleTable(stsd: Buffer, fragments: Fragment[], audioAt: number) {
  const sizes = fragments.flatMap((fragment) => fragment.sizes);
  const lengths = runs(fragments.flatMap((fragment) => fragment.durations));
  let chunk = 1;
  const chunks = runs(fragments.map((fragment) => fragment.sizes.length)).map(
    ([count, samples]) => {
      chunk += count;
      return [chunk - count, samples, 1];
    },
  );
  let offset = audioAt;
  const offsets = fragments.map(({ audio }) => (offset += audio.length) - audio.length);
  return box(
    "stbl",
    stsd,
    box("stts", numbers([0, lengths.length, ...lengths.flat()])),
    box("stsc", numbers([0, chunks.length, ...chunks.flat()])),
    box("stsz", numbers([0, 0, sizes.length, ...sizes])),
    box("stco", numbers([0, offsets.length, ...offsets])),
  );
}

/** Copies a box, swapping the ones inside it that `swap` returns something else for. */
function rebuild(
  data: Buffer,
  parent: Range,
  type: string,
  swap: (child: Box, whole: Buffer) => Uint8Array,
): Buffer<ArrayBuffer> {
  const children = [...boxesIn(data, parent)];
  return box(type, ...children.map((child) => swap(child, data.subarray(child.at, child.end))));
}

/**
 * YouTube sends its audio in fragments, and iOS downloads every one of them before it plays the
 * first. This lists all the samples up front instead, as in any other MP4, without touching the
 * audio. Throws when the file isn't one fragmented audio track.
 */
export function toPlainMp4(data: Buffer) {
  const file = { start: 0, end: data.length };
  const moov = only(data, file, "moov");
  const trak = only(data, moov, "trak");
  const trex = findBox(data, moov, "mvex", "trex");
  const mdhd = findBox(data, trak, "mdia", "mdhd");
  const stsd = findBox(data, trak, "mdia", "minf", "stbl", "stsd");
  if (!trex || !mdhd || !stsd || data[mdhd.start] !== 0) throw new Error("Unsupported audio");

  const readDefault = numbersFrom(data, trex.start + 12);
  const defaults = { duration: readDefault(), size: readDefault() };
  const parts = [...boxesIn(data, file)];
  if (parts.at(-1)?.end !== data.length) throw new Error("Unsupported audio");
  const fragments = parts
    .filter(({ type }) => type === "moof")
    .map((moof) => readFragment(data, moof, defaults));
  if (!fragments.length) throw new Error("Unsupported audio");

  const length = Buffer.from(data.subarray(mdhd.start, mdhd.end));
  const total = fragments.flatMap(({ durations }) => durations).reduce((sum, one) => sum + one, 0);
  length.writeUInt32BE(total, 16);
  const header = (audioAt: number) => {
    const swap = (child: Box, whole: Buffer): Uint8Array => {
      if (child.type === "mvex") return whole.subarray(0, 0);
      if (child.type === "mdhd") return box("mdhd", length);
      if (child.type === "stbl")
        return sampleTable(data.subarray(stsd.start - 8, stsd.end), fragments, audioAt);
      return ["trak", "mdia", "minf"].includes(child.type)
        ? rebuild(data, child, child.type, swap)
        : whole;
    };
    return Buffer.concat([
      box("ftyp", Buffer.from("M4A \0\0\0\0M4A isommp42", "latin1")),
      rebuild(data, moov, "moov", swap),
    ]);
  };
  // The offsets are inside the header, whose size doesn't depend on them.
  const audioAt = header(0).length + 8;
  return Buffer.concat([header(audioAt), box("mdat", ...fragments.map(({ audio }) => audio))]);
}
