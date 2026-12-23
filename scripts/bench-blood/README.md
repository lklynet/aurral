# Audio profiling with Blood

Run `node scripts/bench-blood.mts` from the repository root with the project dependencies installed. The benchmark uses Node 26, Blood 0.0.20, clang and wasm-ld 23, FFmpeg 9, FLAC 1.5 and curl on Linux x86-64. Set `BLOOD_CC` and `BLOOD_WASM_LD` if your LLVM binaries have versioned names.

The runner builds a freestanding Wasm module, verifies the kernels, and compares them with the existing TypeScript analyzer. It caches hash-checked downloads and writes generated files and raw timings to `.scratch/blood/`. The application never loads the benchmark. No server, database or Library is involved.

## Local result

On an AMD Ryzen 7 PRO 8845HS running Node 26.15.1 at Aurral revision `6f25facd7`, the wide FLAC predictor was the only repeatable win. All 24 files matched. The FFT gave no consistent improvement across formats.

| FLAC input       | TypeScript | Blood predictor | Elapsed change |
| ---------------- | ---------: | --------------: | -------------: |
| FFmpeg 24-bit    |   22.01 ms |        15.77 ms |         −28.4% |
| Reference 24-bit |   20.81 ms |        15.74 ms |         −24.4% |
| FFmpeg 16-bit    |   17.99 ms |        14.89 ms |         −17.3% |
| Reference 16-bit |   14.17 ms |        14.55 ms |          +2.7% |

The reference 16-bit files never invoked the wide predictor. That row shows how much timings can move even when the same arithmetic runs. The results apply to these excerpts and encoders. Library-wide benefit depends on how often the decoder needs wide arithmetic.

## What the numbers mean

Each timing includes opening a file, decoding, resampling, copying data into and out of Wasm, and producing the profile. It excludes one-time module initialization, worker scheduling, throttling and database writes. The runner rejects FFmpeg fallback and requires an exact match for BPM and all 192 profile bytes on every invocation.

Each row averages three per-recording medians. Each median uses 16 warm runs after four warmups, reversing implementation order every other round. Lower elapsed and thread CPU times are better. The baseline runs the unchanged analyzer. Node loader hooks swap functions in memory for the other variants.

- **fft** replaces the two 1,024-sample power transforms. Tempo autocorrelation stays in TypeScript.
- **lpc** replaces the wide FLAC linear predictor with a 64-bit integer implementation. Blocks using the existing 32-bit, fixed or verbatim paths bypass it.
- **both** swaps both parts on FLAC inputs.

Each excerpt starts 10 seconds in and lasts 24 seconds. The analyzer chooses its usual analysis window. FLAC rows use 4,096-sample FFmpeg blocks. The reference rows re-encode those files losslessly with the reference FLAC encoder at level 5. The 24-bit encodes test decoder behavior on transcoded audio. The source recordings are lossy.

## Recordings

- [Maple Leaf Rag](https://commons.wikimedia.org/wiki/File:Scott_Joplin_-_Maple_Leaf_Rag.ogg) by Scott Joplin, rendered by Pracchia-78, public domain.
- [Funkorama](<https://commons.wikimedia.org/wiki/File:Funkorama_(MacLeod,_Kevin)_(ISRC_USUAN1100474).oga>) by Kevin MacLeod, [CC BY 3.0 US](https://creativecommons.org/licenses/by/3.0/us/).
- [Sax, Rock, and Roll](https://commons.wikimedia.org/wiki/File:Kevin_MacLeod_-_Sax,_Rock,_and_Roll.ogg) by Kevin MacLeod, [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/).
