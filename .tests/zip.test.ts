import assert from "node:assert/strict";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { afterAll, test } from "vite-plus/test";
import {
  extractZipEntry,
  planZip,
  readZipEntries,
  ZipFormatError,
  zipStream,
} from "../backend/services/zip.ts";

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-zip-"));
const at = (name: string) => path.join(dir, name);
const save = (plan: Awaited<ReturnType<typeof planZip>>, name: string) =>
  pipeline(zipStream(plan), createWriteStream(at(name)));

afterAll(() => fs.rm(dir, { recursive: true, force: true }));

test("the promised size is exact for hundreds of files with long names", async () => {
  await fs.writeFile(at("song"), "song");
  await fs.writeFile(at("old"), "");
  await fs.utimes(at("old"), 0, 0);
  const files = Array.from({ length: 700 }, (_, index) => ({
    name: `Björk/${"A long album title ".repeat(5)}/${index}.flac`,
    path: at(index === 0 ? "old" : "song"),
  }));
  const plan = await planZip(files);
  await save(plan, "many.zip");
  assert.equal((await fs.stat(at("many.zip"))).size, plan.totalSize);
  const entries = await readZipEntries(at("many.zip"));
  assert.deepEqual(
    entries.map((entry) => entry.name),
    files.map((file) => file.name),
  );
});

test("a file that changes size after planning stops the zip", async () => {
  for (const content of ["longer than planned", "short"]) {
    await fs.writeFile(at("changing"), "as planned");
    const plan = await planZip([{ name: "changing", path: at("changing") }]);
    await fs.writeFile(at("changing"), content);
    await assert.rejects(save(plan, "changed.zip"), /File changed while zipping/);
  }
});

test("damaged contents are reported as a damaged zip", async () => {
  await fs.writeFile(at("song"), "song contents");
  await save(await planZip([{ name: "song", path: at("song") }]), "damaged.zip");
  const bytes = await fs.readFile(at("damaged.zip"));
  bytes.write("noise", bytes.indexOf("song contents"));
  await fs.writeFile(at("damaged.zip"), bytes);
  const [entry] = await readZipEntries(at("damaged.zip"));
  assert.ok(entry);
  await assert.rejects(extractZipEntry(at("damaged.zip"), entry, at("out")), ZipFormatError);
});
