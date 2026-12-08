import { describe, expect, it } from "vite-plus/test";
import {
  computeGenreLift,
  computeObscurityPercentile,
  computeTasteOverlap,
  type PoolStats,
} from "../../lib/profileTelemetry.ts";
import { mergeTopPlays } from "../../hub/src/listening.ts";

const POOL: PoolStats = {
  version: 1,
  artists: {
    total: 400_000,
    medianListeners: 14_000,
    percentiles: [
      { p: 10, listeners: 300 },
      { p: 25, listeners: 2_000 },
      { p: 50, listeners: 14_000 },
      { p: 75, listeners: 50_000 },
      { p: 90, listeners: 120_000 },
    ],
    buckets: [
      { min: 10, max: 200, share: 0.1 },
      { min: 200, max: 5000, share: 0.4 },
      { min: 5000, max: null, share: 0.5 },
    ],
  },
  genres: [
    { key: "pop", name: "Pop", share: 0.2 },
    { key: "shoegaze", name: "Shoegaze", share: 0.03 },
    { key: "ambient", name: "Ambient", share: 0.04 },
    { key: "hip-hop", name: "Hip Hop", share: 0.1 },
  ],
  decades: [
    { decade: 1990, share: 0.2 },
    { decade: 2020, share: 0.3 },
  ],
};

describe("profile telemetry math", () => {
  it("interpolates obscurity percentile across pool percentiles", () => {
    expect(computeObscurityPercentile(100, POOL)).toBe(10);
    expect(computeObscurityPercentile(14_000, POOL)).toBe(50);
    expect(computeObscurityPercentile(500_000, POOL)).toBe(90);
    const mid = computeObscurityPercentile(1_000, POOL);
    expect(mid).toBeGreaterThan(10);
    expect(mid).toBeLessThan(25);
    expect(computeObscurityPercentile(1_000, null)).toBeNull();
  });

  it("ranks genre lift against pool shares and falls back cleanly without pool", () => {
    const userGenres = [
      { key: "pop", name: "Pop", share: 0.05 },
      {
        key: "shoegaze",
        name: "Shoegaze",
        share: 0.24,
        artists: [{ name: "Slowdive" }, { name: "Ride" }],
      },
      { key: "ambient", name: "Ambient", share: 0.12 },
      { key: "hiphop", name: "Hip Hop", share: 0.2 },
    ];
    const lifted = computeGenreLift(userGenres, POOL);
    expect(lifted.map((g) => g.key)).toEqual(["shoegaze", "ambient", "hiphop", "pop"]);
    expect(lifted[0]?.lift).toBeCloseTo(8, 2);
    expect(lifted[0]?.artists).toEqual([{ name: "Slowdive" }, { name: "Ride" }]);
    expect(lifted[2]?.lift).toBeCloseTo(2, 2);
    expect(lifted[3]?.lift).toBeCloseTo(0.25, 2);

    const noPool = computeGenreLift(userGenres, null);
    expect(noPool.map((g) => g.key)).toEqual(["shoegaze", "hiphop", "ambient", "pop"]);
    expect(noPool[0]?.lift).toBeNull();
  });

  it("computes taste overlap, shared genres, and unheard artists", () => {
    const viewer = {
      artists: [
        { name: "Slowdive", plays: 30 },
        { name: "Grouper", plays: 20 },
      ],
      stats: {
        genres: [
          { key: "shoegaze", name: "Shoegaze", share: 0.6 },
          { key: "ambient", name: "Ambient", share: 0.4 },
        ],
      },
    };
    const friend = {
      artists: [
        { name: "Slowdive", plays: 25 },
        { name: "Burial", plays: 18 },
      ],
      stats: {
        genres: [
          { key: "shoegaze", name: "Shoegaze", share: 0.5 },
          { key: "idm", name: "IDM", share: 0.5 },
        ],
      },
    };
    const overlap = computeTasteOverlap(viewer, friend);
    expect(overlap?.sharedArtists).toEqual(["Slowdive"]);
    expect(overlap?.sharedGenres).toEqual(["Shoegaze"]);
    expect(overlap?.unheardArtists.map((a) => a.name)).toEqual(["Burial"]);
    expect(overlap?.matchPct).toBeGreaterThan(30);
    expect(overlap?.matchPct).toBeLessThan(90);

    const nonLatin = computeTasteOverlap(
      { artists: [], stats: { genres: [{ key: "演歌", name: "演歌", share: 1 }] } },
      { artists: [], stats: { genres: [{ key: "民謡", name: "民謡", share: 1 }] } },
    );
    expect(nonLatin?.matchPct).toBe(0);
    expect(nonLatin?.sharedGenres).toEqual([]);
  });

  it("merges extended telemetry fields across multiple Hub snapshots", () => {
    const hours = Array.from({ length: 24 }, () => 0);
    const heatmapA = Array.from({ length: 168 }, (_, i) => (i === 10 ? 4 : 0));
    const heatmapB = Array.from({ length: 168 }, (_, i) => (i === 10 ? 2 : 0));
    const merged = mergeTopPlays([
      {
        artists: [{ name: "Slowdive", plays: 10 }],
        albums: [],
        tracks: [],
        stats: {
          plays: 30,
          minutes: 120,
          artists: 10,
          hours,
          uniqueTracks: 20,
          streakDays: 5,
          albumPlayRate: 0.6,
          discoveryRate: 0.2,
          heatmap: heatmapA,
          genres: [
            {
              key: "shoegaze",
              name: "Shoegaze",
              share: 0.5,
              artists: [{ name: "Slowdive" }, { name: "Lush" }],
            },
          ],
          decades: [{ decade: 1990, share: 0.8 }],
          obscurity: {
            medianListeners: 2000,
            sampledArtists: 8,
            deepest: { name: "Duster", listeners: 400 },
            mainstream: { name: "Radiohead", listeners: 180_000 },
          },
        },
      },
      {
        artists: [{ name: "Slowdive", plays: 5 }],
        albums: [],
        tracks: [],
        stats: {
          plays: 10,
          minutes: 40,
          artists: 4,
          hours,
          uniqueTracks: 8,
          streakDays: 7,
          albumPlayRate: 0.2,
          discoveryRate: 0.6,
          heatmap: heatmapB,
          genres: [
            {
              key: "shoegaze",
              name: "Shoegaze",
              share: 0.1,
              artists: [{ name: "Ride" }, { name: "Slowdive" }],
            },
          ],
          decades: [{ decade: 1990, share: 0.4 }],
          obscurity: {
            medianListeners: 6000,
            sampledArtists: 3,
            deepest: { name: "Grouper", listeners: 900 },
            mainstream: { name: "Slowdive", listeners: 40_000 },
          },
        },
      },
    ]);
    expect(merged?.stats?.plays).toBe(40);
    expect(merged?.stats?.streakDays).toBe(7);
    expect(merged?.stats?.albumPlayRate).toBe(0.5);
    expect(merged?.stats?.discoveryRate).toBe(0.3);
    expect(merged?.stats?.heatmap?.[10]).toBe(6);
    expect(merged?.stats?.genres?.[0]).toEqual({
      key: "shoegaze",
      name: "Shoegaze",
      share: 0.4,
      artists: [{ name: "Slowdive" }, { name: "Lush" }, { name: "Ride" }],
    });
    expect(merged?.stats?.decades?.[0]).toEqual({ decade: 1990, share: 0.7 });
    expect(merged?.stats?.obscurity?.medianListeners).toBe(2000);
    expect(merged?.stats?.obscurity?.deepest?.name).toBe("Duster");
    expect(merged?.stats?.obscurity?.mainstream?.name).toBe("Radiohead");
  });
});
