import assert from "node:assert/strict";
import path from "node:path";
import { afterAll, test } from "vite-plus/test";
import { loadCatalogue } from "../catalogue/catalogue.ts";
import { crashLab } from "../crash/lab.ts";
import { planWorld, type PlannedTrack } from "../library/generate.ts";
import { connectSlskd } from "../services/slskd.ts";
import { has, ports } from "./eden.ts";

// Kills Aurral at a point, starts it again and expects one job and one file for every
// song and no leftovers. EDEN_CRASH_EVERY=1 tries every point; the default samples them.
// EDEN_CRASH_FROM starts at a later point.
const EVERY = Number(process.env.EDEN_CRASH_EVERY ?? 25);
const FROM = Number(process.env.EDEN_CRASH_FROM ?? 1);
const SETTLED = ["done", "failed", "blocked", "cancelled"];

const catalogue = loadCatalogue();
const releases = planWorld(catalogue).filter(({ tracks }) => tracks.length >= 8);
const albums = releases.filter(({ tracks }) => tracks.length === 12).values();
const songs = releases
  .filter(({ tracks }) => tracks.length !== 12)
  .flatMap(({ tracks }) => tracks.slice(0, 1))
  .values();
const lab = await crashLab(ports);
afterAll(() => lab.close());

const albumOf = ({ album }: PlannedTrack) => ({
  albumMbid: album.id,
  albumName: album.title,
  artistMbid: album.artistid ?? "",
  artistName: catalogue.artists.get(album.artistid ?? "")?.artistname ?? "",
});
function nextSong() {
  const song = songs.next().value;
  assert.ok(song, "Eden's world has too few releases for every point");
  return {
    tracks: 1,
    since: Date.now(),
    start: () =>
      lab.api.post("/library/downloads/track", {
        ...albumOf(song),
        releaseMbid: song.release.id,
        trackName: song.track.trackname ?? "",
        trackMbid: song.track.recordingid ?? "",
        durationMs: song.durationMs,
        trackNumber: song.track.trackposition ?? 1,
      }),
  };
}
function nextAlbum() {
  const [first] = albums.next().value?.tracks ?? [];
  assert.ok(first, "Eden's world has too few 12-track albums for every point");
  return {
    tracks: 12,
    since: Date.now(),
    start: () => lab.api.post("/library/albums/request", albumOf(first)),
  };
}

type Request = ReturnType<typeof nextSong>;

// By time, because Aurral drops the album ID of a song named "[untitled]".
const jobsOf = ({ since }: Request) =>
  lab.rows("SELECT status, final_path, error FROM download_jobs WHERE created_at >= ?", since);
const isSettled = (request: Request) => {
  const jobs = jobsOf(request);
  return (
    jobs.length >= request.tracks && jobs.every(({ status }) => SETTLED.includes(String(status)))
  );
};

type Crash = Awaited<ReturnType<typeof lab.crashAt>>;

// Every song is kept once. Only one that was still on its way is fetched again, and up
// to three are at once.
function problems(request: Request, before: { files: string[]; fetched: number }, crash: Crash) {
  const isNew = (file: string) => !before.files.includes(file);
  const jobs = jobsOf(request);
  const kept = jobs.map((job) => path.relative(lab.root, String(job.final_path))).sort();
  const added = lab.keptFiles().filter(isNew);
  const imported = crash?.left.filter((file) => file.startsWith("library/") && isNew(file)) ?? [];
  const refetched = lab.fetched().length - before.fetched - request.tracks;
  const found: string[] = [];
  if (jobs.length !== request.tracks) found.push(`${jobs.length} jobs`);
  for (const { status, error } of jobs)
    if (status !== "done") found.push(`${String(status)}: ${String(error)}`);
  if (added.join("\n") !== kept.join("\n"))
    found.push(`kept ${kept.join(", ")} but ${added.join(", ")} are there`);
  if (refetched > (crash ? Math.min(3, request.tracks - imported.length) : 0))
    found.push(`${refetched} songs fetched again`);
  return found;
}

async function sweep(next: () => Request, every: number) {
  const failures: string[] = [];
  for (let point = FROM; ; point += every) {
    const request = next();
    const before = { files: lab.keptFiles(), fetched: lab.fetched().length };
    const crash = await lab.crashAt(point, request.start, () => isSettled(request));
    const found = problems(request, before, crash);
    if (process.env.EDEN_CRASH_EVERY) console.log(point, crash?.reached, found.join("; "));
    if (found.length > 0)
      failures.push(`${point} (${crash?.reached ?? "no crash"}): ${found.join("; ")}`);
    if (!crash) break;
  }
  assert.deepEqual(failures, []);
}

const useYtdlp = (enabled: boolean) =>
  lab.api.post("/settings", { integrations: { ytdlp: { enabled } } });
const options = { timeout: 3_600_000 };

test("a song survives a crash at any point of its download", options, async () => {
  await useYtdlp(true);
  await sweep(nextSong, EVERY);
});

test("an album survives a crash at any point of its download", options, async () => {
  await useYtdlp(true);
  await sweep(nextAlbum, EVERY * 8);
});

test.skipIf(!has("slskd"))(
  "a Soulseek song survives a crash at any point of its download",
  options,
  async () => {
    await useYtdlp(false);
    await connectSlskd(lab.api, ports);
    await sweep(nextSong, EVERY * 2);
  },
);
