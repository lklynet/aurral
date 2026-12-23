import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const sources = [
  [
    "rag",
    "0/09/Scott_Joplin_-_Maple_Leaf_Rag.ogg",
    "9348ee28307391f8d64dcdcc85663214e8f605c061b7974820ca8a736ced8a39",
  ],
  [
    "funk",
    "7/7c/Funkorama_(MacLeod,_Kevin)_(ISRC_USUAN1100474).oga",
    "e40199a18fd12d77c1617dc10cea9eae49aba129a8a587e85ed1863d01153fde",
  ],
  [
    "rock",
    "0/0c/Kevin_MacLeod_-_Sax,_Rock,_and_Roll.ogg",
    "92ad66867c1ee481af6638ccabde58c8786a2ae021d8ef954c52f154a843ec19",
  ],
];
const formats = {
  "16.flac": ["-frame_size", "4096", "-sample_fmt", "s16"],
  "24.flac": ["-frame_size", "4096", "-sample_fmt", "s32", "-bits_per_raw_sample", "24"],
  mp3: ["-b:a", "192k"],
  opus: ["-b:a", "128k"],
  ogg: ["-q:a", "4"],
  wav: [],
};
const dir = fileURLToPath(new URL("../../.scratch/blood/fixtures/", import.meta.url));
mkdirSync(dir, { recursive: true });

export function fixtures() {
  const files = [];
  for (const [name, path, hash] of sources) {
    const src = join(dir, name + ".ogg");
    if (!existsSync(src)) {
      execFileSync("curl", [
        "-fsSL",
        "--retry",
        "2",
        "https://upload.wikimedia.org/wikipedia/commons/" + path,
        "-o",
        src,
      ]);
    }
    assert.equal(createHash("sha256").update(readFileSync(src)).digest("hex"), hash);
    for (const [format, args] of Object.entries(formats)) {
      const file = join(dir, name + ".clip." + format);
      execFileSync("ffmpeg", [
        "-y",
        "-v",
        "error",
        "-ss",
        "10",
        "-t",
        "24",
        "-i",
        src,
        "-af",
        "asetpts=N/SR/TB",
        "-ar",
        format === "opus" ? "48000" : "44100",
        "-ac",
        "2",
        ...args,
        file,
      ]);
      files.push({ file, format, track: name });
      if (format.endsWith(".flac")) {
        const reference = join(dir, name + ".reference." + format);
        execFileSync("flac", ["-s", "-f", "-5", file, "-o", reference]);
        files.push({ file: reference, format: "reference." + format, track: name });
      }
    }
  }
  return files;
}
