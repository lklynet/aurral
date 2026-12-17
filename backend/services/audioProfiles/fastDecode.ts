import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { createFlacDecoder, type DecodeSession } from "./flacDecoder.ts";
import { createPcmDecoder } from "./pcmDecoder.ts";
import type { PcmSink } from "./pcmResampler.ts";
import { createWasmDecoders } from "./wasmDecoders.ts";

type FormatKind = "flac" | "pcm" | "mp3" | "opus" | "vorbis" | "fallback";

function detectOgg(probe: Buffer, len: number): FormatKind {
  const bodyStart = 27 + (probe[26] ?? 0);
  if (bodyStart + 8 > len) return "fallback";
  const id = probe.toString("latin1", bodyStart, bodyStart + 8);
  if (id === "OpusHead") return "opus";
  return id.startsWith("\x01vorbis") ? "vorbis" : "fallback";
}

function isMpegSync(probe: Buffer) {
  const b1 = probe[1] ?? 0;
  return probe[0] === 0xff && (b1 & 0xe0) === 0xe0 && (b1 & 6) === 2;
}

function detectFormat(fd: number, fileSize: number, path: string, probe: Buffer): FormatKind {
  const len = Math.min(probe.length, fileSize);
  if (len < 12 || readSync(fd, probe, 0, len, 0) < 12) return "fallback";
  const magic = probe.toString("latin1", 0, 4);
  if (magic === "fLaC") return "flac";
  if (magic === "OggS") return detectOgg(probe, len);
  const sub = probe.toString("latin1", 8, 12);
  if ((magic === "RIFF" && sub === "WAVE") || (magic === "FORM" && sub === "AIFF")) return "pcm";
  if (magic.startsWith("ID3")) return path.toLowerCase().endsWith(".mp3") ? "mp3" : "fallback";
  return isMpegSync(probe) ? "mp3" : "fallback";
}

export function createFastDecoder() {
  const sharedBuf = Buffer.allocUnsafe(2_097_152);
  const probe = Buffer.allocUnsafe(64);
  const openFlac = createFlacDecoder(sharedBuf);
  const openPcm = createPcmDecoder(sharedBuf);
  const wasm = createWasmDecoders(sharedBuf);

  async function openFast(
    path: string,
    startSec: number,
    durationSec: number,
    sink: PcmSink,
  ): Promise<DecodeSession | null> {
    let fd = -1;
    try {
      fd = openSync(path, "r");
      const fileSize = fstatSync(fd).size;
      if (fileSize < 64) {
        closeSync(fd);
        return null;
      }
      const kind = detectFormat(fd, fileSize, path, probe);
      let session: DecodeSession | null = null;
      if (kind === "flac") session = openFlac(fd, fileSize, startSec, durationSec, sink);
      else if (kind === "pcm") session = openPcm(fd, fileSize, startSec, sink);
      else if (kind === "mp3")
        session = await wasm.openMp3(fd, fileSize, startSec, durationSec, sink);
      else if (kind === "opus")
        session = await wasm.openOpus(fd, fileSize, startSec, durationSec, sink);
      else if (kind === "vorbis")
        session = await wasm.openVorbis(fd, fileSize, startSec, durationSec, sink);

      if (!session) {
        closeSync(fd);
        return null;
      }
      const ownedFd = fd;
      fd = -1;
      return {
        fillTo: (targetSamples) => session.fillTo(targetSamples),
        close() {
          try {
            session.close();
          } finally {
            closeSync(ownedFd);
          }
        },
      };
    } catch {
      if (fd >= 0) closeSync(fd);
      return null;
    }
  }

  return { openFast, free: wasm.free };
}
