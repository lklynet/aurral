import { afterEach, expect, test, vi } from "vite-plus/test";
import { chmod, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { parseFile } from "music-metadata";

const writer = vi.hoisted(() => ({
  copyFails: false,
  hideWriteOnce: false,
  syscall: "chown",
  code: "EPERM",
  groupFails: false,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    chown: async (...args: Parameters<typeof actual.chown>) => {
      if (writer.groupFails) throw Object.assign(new Error("chown failed"), { code: "EPERM" });
      return actual.chown(...args);
    },
  };
});

// Stands in for the writer refusing a file another user owns, which a test run by
// one user cannot create. Any other file goes to the real writer.
vi.mock("music-metadata/node", async (importOriginal) => {
  const actual = await importOriginal<typeof import("music-metadata/node")>();
  return {
    ...actual,
    updateFile: vi.fn(async (...args: Parameters<typeof actual.updateFile>) => {
      const owned = args[0].toString().endsWith(".tmp");
      if (writer.hideWriteOnce) {
        writer.hideWriteOnce = false;
        throw new Error(`Failed to write '${args[0].toString()}'`, {
          cause: Object.assign(new Error("not visible yet"), {
            code: "ENOENT",
            syscall: "fstat",
          }),
        });
      }
      if (!owned || writer.copyFails) {
        const cause = Object.assign(new Error("chown failed"), {
          code: writer.code,
          syscall: writer.syscall,
        });
        throw new Error(`Failed to write '${args[0].toString()}'`, { cause });
      }
      return actual.updateFile(...args);
    }),
  };
});

const { writeAudioTags } = await import("../../backend/services/audioTags.ts");
const { writeImportedFileMetadata } = await import("../../backend/services/downloadUtils.ts");
const { logger } = await import("../../backend/services/logger.ts");

let dir = "";
afterEach(async () => {
  Object.assign(writer, {
    copyFails: false,
    hideWriteOnce: false,
    syscall: "chown",
    code: "EPERM",
    groupFails: false,
  });
  await rm(dir, { recursive: true, force: true });
});

async function makeSong() {
  dir = await mkdtemp(path.join(os.tmpdir(), "aurral-tags-owner-"));
  const file = path.join(dir, "song.flac");
  execFileSync("ffmpeg", [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "anullsrc",
    "-t",
    "0.2",
    file,
  ]);
  await chmod(file, 0o664);
  return file;
}

test("tags a file whose owner cannot be kept", async () => {
  const file = await makeSong();
  await writeAudioTags(file, { title: "New title" });
  expect((await parseFile(file)).common.title).toBe("New title");
  expect((await stat(file)).mode & 0o777).toBe(0o664);
  expect(await readdir(dir)).toEqual(["song.flac"]);
});

test("leaves the original alone when the copy cannot be tagged", async () => {
  const file = await makeSong();
  const before = await stat(file);
  writer.copyFails = true;
  await expect(writeAudioTags(file, { title: "New title" })).rejects.toThrow("song.flac");
  expect((await stat(file)).ino).toBe(before.ino);
  expect(await readdir(dir)).toEqual(["song.flac"]);
});

async function expectUntouched(file: string) {
  const before = await stat(file);
  await expect(writeAudioTags(file, { title: "New title" })).rejects.toThrow("song.flac");
  expect((await stat(file)).ino).toBe(before.ino);
  expect(await readdir(dir)).toEqual(["song.flac"]);
}

test("leaves a file alone when the refusal is not about its owner", async () => {
  const file = await makeSong();
  writer.syscall = "open";
  await expectUntouched(file);
});

test("leaves a file alone when only its group can read it and the group is lost", async () => {
  const file = await makeSong();
  await chmod(file, 0o640);
  writer.groupFails = true;
  await expectUntouched(file);
});

test("tags a file it may not write to by replacing it", async () => {
  const file = await makeSong();
  Object.assign(writer, { syscall: "open", code: "EACCES" });
  await writeAudioTags(file, { title: "New title" });
  expect((await parseFile(file)).common.title).toBe("New title");
  expect(await readdir(dir)).toEqual(["song.flac"]);
});

test("logs the underlying error code and cause when post-import tagging fails", async () => {
  const file = await makeSong();
  Object.assign(writer, { syscall: "open", code: "EROFS" });
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
  try {
    await writeImportedFileMetadata(
      file,
      { trackName: "New title" },
      { source: "slskd", jobId: 7 },
    );
    expect(warn).toHaveBeenCalledTimes(1);
    const meta = warn.mock.calls[0]?.[2];
    const reason = meta && "reason" in meta ? meta.reason : undefined;
    expect(reason).toContain("EROFS");
    expect(reason).toContain("chown failed");
  } finally {
    warn.mockRestore();
  }
});

test("retries a tag write the share briefly hides", async () => {
  const file = await makeSong();
  writer.hideWriteOnce = true;
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
  try {
    await writeImportedFileMetadata(
      file,
      { trackName: "New title" },
      { source: "slskd", jobId: 8 },
    );
    expect(warn).not.toHaveBeenCalled();
    expect((await parseFile(file)).common.title).toBe("New title");
  } finally {
    warn.mockRestore();
  }
});

test("writes the cover and the delivered album's remaining tags after import", async () => {
  const file = await makeSong();
  await writeAudioTags(file, {
    album: "Delivered Album",
    albumArtist: "Various Artists",
    trackNumber: 8,
  });
  const cover = Buffer.from("cover-art");
  await writeImportedFileMetadata(
    file,
    { trackName: "New title", albumName: "Requested Album", trackNumber: 3 },
    { keepSourceAlbum: true, cover: { data: cover, format: "image/jpeg" } },
  );
  const parsed = await parseFile(file);
  expect(parsed.common.title).toBe("New title");
  expect(parsed.common.album).toBe("Delivered Album");
  expect(parsed.common.trackNumber).toBe(8);
  expect(parsed.common.picture?.length).toBe(1);
  expect(parsed.common.picture?.[0]?.format).toBe("image/jpeg");
  expect(Buffer.from(parsed.common.picture?.[0]?.data ?? [])).toEqual(cover);
});
