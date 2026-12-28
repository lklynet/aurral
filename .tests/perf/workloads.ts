import assert from "node:assert/strict";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { writeAudioFixture, writeFlacFixture } from "../helpers/flacFixture.ts";
import { testWebSocketClient } from "../helpers/userFixtures.ts";

type Context = { userId: number; baseDir: string; samples: number };
export type Workload = {
  name: string;
  prepare: (context: Context) => Promise<{
    run: (iteration: number) => void | number | Promise<void>;
    close?: () => void;
  }>;
};

// Import services only after the harness has selected the disposable database.
async function scanFiles(root: string, album: number) {
  const name = `Scan Album ${album}`;
  return Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      writeFlacFixture(join(root, name, `${index + 1}.flac`), {
        artist: "Scan Artist",
        album: name,
        title: `Song ${album}.${index}`,
        track: index + 1,
      }),
    ),
  );
}

async function scanFixture(baseDir: string) {
  const { scanMusicRoot } = await import("../../backend/services/libraryFileScanner.ts");
  const rootPath = join(baseDir, "scan");
  const root = { rootPath, source: "readonly" } as const;
  if (!existsSync(rootPath)) {
    for (let i = 0; i < 10; i++) await scanFiles(rootPath, i);
    assert.equal((await scanMusicRoot(root)).filesIndexed, 120);
  }
  return { root, scanMusicRoot };
}

export const workloads: Workload[] = [
  {
    name: "wrapped local listening history",
    async prepare({ userId }) {
      const { readLocalWrappedHistory, enrichWrappedPlaysFromLibrary } =
        await import("../../backend/services/wrapped/history.ts");
      const { calculateWrapped, wrappedPeriod } =
        await import("../../backend/services/wrapped/metrics.ts");
      const period = wrappedPeriod(2025, "UTC");
      return {
        run() {
          const plays = readLocalWrappedHistory(userId, period);
          const result = calculateWrapped(plays, period, enrichWrappedPlaysFromLibrary);
          assert.ok(result.totalPlays > 4_900 && result.topSongs.length === 100);
        },
      };
    },
  },
  {
    name: "playlist status to 12 tabs",
    async prepare({ userId }) {
      const { websocketService } = await import("../../backend/services/websocketService.ts");
      const { startPlaylistStatusBroadcasts } =
        await import("../../backend/services/playlists/playlistStatusBroadcaster.ts");
      const stop = startPlaylistStatusBroadcasts();
      return {
        run() {
          let bytes = 0;
          let deliveries = 0;
          const tabs = Array.from({ length: 12 }, (_, index) => {
            const client = testWebSocketClient(userId, ["playlists"], (message) => {
              deliveries++;
              bytes += Buffer.byteLength(message);
            });
            client.id = `tab-${index}`;
            websocketService.clients.add(client);
            return client;
          });
          try {
            websocketService.emit("subscriptions-changed");
            assert.equal(deliveries, 12);
            assert.ok(bytes > 0);
            return bytes;
          } finally {
            for (const tab of tabs) websocketService.clients.delete(tab);
          }
        },
        close: stop,
      };
    },
  },
  {
    name: "job queue, deduplicate and settle 100 jobs",
    async prepare() {
      const { defineQueue } = await import("../../backend/services/jobs/queue.ts");
      const queue = defineQueue<{ jobId: string }>({
        name: "perf",
        group: "worker",
        leaseMs: 60_000,
        maxAttempts: 3,
        retryDelayMs: 0,
        timeoutMs: 60_000,
        skipInTest: true,
        start: async () => {},
      });
      return {
        run() {
          for (let i = 0; i < 100; i++) {
            const jobId = `track-${i}`;
            const id = queue.enqueue({ jobId }, { dedupeKey: jobId });
            assert.equal(queue.enqueue({ jobId }, { dedupeKey: jobId }), id);
          }
          for (let i = 0; i < 100; i++) {
            const job = queue.claim();
            assert.ok(job && job.heartbeat() === "held" && job.ack());
          }
        },
      };
    },
  },
  {
    name: "audio profile from a 30 second FLAC",
    async prepare({ baseDir }) {
      const { createAnalyzer } = await import("../../backend/services/audioProfiles/analysis.ts");
      const analyze = createAnalyzer();
      const signal = new AbortController().signal;
      const path = join(baseDir, "pulse.flac");
      await writeAudioFixture(path, {
        seconds: 30,
        input: "aevalsrc=sin(2*PI*220*t)*exp(-10*mod(t\\,0.5)):s=16000",
      });
      return {
        async run() {
          const profile = await analyze(path, signal, 30000);
          assert.ok(profile?.result);
        },
        close: () => analyze.free(),
      };
    },
  },
  {
    name: "library scan, 120 unchanged files",
    async prepare({ baseDir }) {
      const { root, scanMusicRoot } = await scanFixture(baseDir);
      return {
        async run() {
          const result = await scanMusicRoot(root);
          assert.equal(result.filesIndexed, 120);
          assert.equal(result.changed, false);
        },
      };
    },
  },
  {
    name: "library scan, add one album",
    async prepare({ baseDir, samples }) {
      const { root, scanMusicRoot } = await scanFixture(baseDir);
      const albums: string[][] = [];
      for (let i = 0; i <= samples; i++) albums.push(await scanFiles(root.rootPath, 10 + i));
      return {
        async run(iteration) {
          const result = await scanMusicRoot({
            ...root,
            changedPaths: albums[iteration]!,
            syncSearch: "auto",
          });
          assert.equal(result.filesIndexed, 12);
          assert.equal(result.changed, true);
        },
      };
    },
  },
];
