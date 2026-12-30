import { test, beforeEach, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import sharp from "sharp";
import { setupIsolatedBackend, cleanupIsolatedState } from "../helpers/backendTestHarness.ts";
import {
  PLAYLIST_COVER_LAYOUTS,
  pickTitleColor,
  playlistLayoutForMixId,
  renderPlaylistCover,
} from "../../backend/services/playlistCoverTemplates.ts";

const [state, generator, artistMatch, imageService, imageProxy] = await setupIsolatedBackend(
  "cover-generator",
  () => import("../../backend/services/playlistArtworkGenerator.ts"),
  () => import("../../backend/services/artistMatch.ts"),
  () => import("../../backend/services/imageService.ts"),
  () => import("../../backend/services/imageProxyService.ts"),
);
const source = await sharp({
  create: { width: 60, height: 40, channels: 3, background: "#134b98" },
})
  .png()
  .toBuffer();
const sourceMetadata = await sharp(source).metadata();
const outputPath = path.join(state.dataDir, "cover.webp");
beforeEach(() => {
  vi.spyOn(artistMatch, "guessArtistMbid").mockImplementation(async (name) =>
    name ? `mbid-${name.toLowerCase()}` : null,
  );
  vi.spyOn(imageService, "getArtistImage").mockImplementation(async (mbid) => {
    const url = `https://images.example.test/${mbid}.png`;
    return { url, images: [{ image: url, front: true, types: ["Artist"] }] };
  });
  vi.spyOn(imageProxy, "fetchRemoteImage").mockResolvedValue({
    buffer: source,
    contentType: "image/png",
    metadata: sourceMetadata,
  });
});
afterAll(() => cleanupIsolatedState(state));

test("regeneration chooses a different playlist artist", async () => {
  const artists = [{ artistName: "First" }, { artistName: "First" }, { artistName: "Second" }];
  const first = await generator.writeGeneratedPlaylistArtwork({
    outputPath,
    title: "After hours",
    artists,
  });
  const next = await generator.writeGeneratedPlaylistArtwork({
    outputPath,
    title: "After hours",
    artists,
    previous: first.state,
  });
  assert.notEqual(next.state.artistKey, first.state.artistKey);
  assert.ok(["first", "second"].includes(next.state.artistKey!));
});

test("simple covers do not request any artist image", async () => {
  const lookup = vi.mocked(imageService.getArtistImage);
  const result = await generator.writeGeneratedPlaylistArtwork({
    outputPath,
    title: "Focus",
    style: "simple",
    artists: [{ artistName: "Artist" }],
  });
  assert.equal(lookup.mock.calls.length, 0);
  assert.equal(result.state.mode, "simple");
  assert.equal(result.state.artistKey, null);
  const metadata = await sharp(await fs.readFile(outputPath)).metadata();
  assert.equal(metadata.format, "webp");
  assert.equal(metadata.width, 1000);
});

test("missing artist images produce a color cover", async () => {
  vi.mocked(imageService.getArtistImage).mockRejectedValue(new Error("offline"));
  const result = await generator.writeGeneratedPlaylistArtwork({
    outputPath,
    title: "Offline",
    artists: [{ artistName: "Artist" }],
  });
  assert.equal(result.state.mode, "artist");
  assert.equal(result.state.artistKey, null);
  assert.equal((await sharp(await fs.readFile(outputPath)).metadata()).width, 1000);
});

test("a failed render preserves existing artwork and legacy sidecars", async () => {
  const legacy = path.join(state.dataDir, "cover.jpg");
  await fs.writeFile(outputPath, "existing cover");
  await fs.writeFile(legacy, "existing legacy cover");
  vi.mocked(imageProxy.fetchRemoteImage).mockResolvedValue({
    buffer: Buffer.from("not an image"),
    contentType: "image/png",
    metadata: sourceMetadata,
  });
  await assert.rejects(
    generator.writeGeneratedPlaylistArtwork({
      outputPath,
      title: "Cover",
      artists: [{ artistName: "Artist" }],
    }),
  );
  assert.equal(await fs.readFile(outputPath, "utf8"), "existing cover");
  assert.equal(await fs.readFile(legacy, "utf8"), "existing legacy cover");
});

test("every layout renders a distinct cover with a long Unicode title", async () => {
  const outputs = new Set<string>();
  for (const layout of PLAYLIST_COVER_LAYOUTS) {
    const buffer = await renderPlaylistCover({
      title: 'Été, 音楽 & "quiet" evenings with friends and a very long playlist name',
      imageBuffer: source,
      layout,
    });
    const metadata = await sharp(buffer).metadata();
    assert.equal(metadata.width, 1000, layout);
    assert.equal(metadata.height, 1000, layout);
    outputs.add(buffer.toString("base64"));
  }
  assert.equal(outputs.size, PLAYLIST_COVER_LAYOUTS.length);
});

test("title colors keep 4.5:1 contrast with the photo behind them", () => {
  const luminance = (hex: string) => {
    const [r = 0, g = 0, b = 0] = [1, 3, 5].map((i) => {
      const channel = parseInt(hex.slice(i, i + 2), 16) / 255;
      return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string) => {
    const [light = 0, dark = 0] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (light + 0.05) / (dark + 0.05);
  };
  const toHex = (rgb: number[]) =>
    `#${rgb.map((value) => value.toString(16).padStart(2, "0")).join("")}`;
  const hueSets = [
    [],
    [{ hue: 0.6, saturation: 0.7 }],
    [
      { hue: 0.15, saturation: 0.3 },
      { hue: 0.95, saturation: 0.9 },
    ],
  ];
  for (let level = 0; level <= 255; level += 15)
    for (const rgb of [
      [level, level, level],
      [level, 255 - level, 128],
      [255, level, 0],
    ] as [number, number, number][])
      for (const hues of hueSets) {
        const color = pickTitleColor(hues, rgb);
        assert.ok(contrast(color, toHex(rgb)) >= 4.5, `${color} on ${toHex(rgb)}`);
      }
  const onDark = pickTitleColor([{ hue: 0.6, saturation: 0.7 }], [20, 24, 30]);
  const onSpeckledDark = pickTitleColor([{ hue: 0.6, saturation: 0.7 }], [20, 24, 30], 0.22);
  assert.ok(luminance(onSpeckledDark) > luminance(onDark));
  assert.equal(playlistLayoutForMixId("daily-1"), "mix");
  assert.equal(playlistLayoutForMixId("on-repeat"), "mix");
  assert.equal(playlistLayoutForMixId("blend-7"), "mix");
  assert.equal(playlistLayoutForMixId("radio-4"), "radio");
  assert.equal(playlistLayoutForMixId("artist-4"), "radio");
  assert.equal(playlistLayoutForMixId("unplayed"), "cover");
  assert.equal(playlistLayoutForMixId("listens-7"), "cover");
});

test("cover layout strengthens the top shade when a bright band sits behind line two", async () => {
  const brightBand = await sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000"><rect width="1000" height="1000" fill="#0d0d10"/><rect y="200" width="1000" height="160" fill="#ffffff"/></svg>`,
    ),
  )
    .png()
    .toBuffer();
  const rendered = await renderPlaylistCover({
    title: "Your Top Songs 2026",
    imageBuffer: brightBand,
    layout: "cover",
  });
  const pixel = await sharp(rendered)
    .extract({ left: 900, top: 320, width: 1, height: 1 })
    .raw()
    .toBuffer();
  const channel = (pixel[0] ?? 255) / 255;
  const bgLuminance = channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  const renderedContrast = (1 + 0.05) / (bgLuminance + 0.05);
  assert.ok(
    renderedContrast >= 3.2,
    `expected >= 3.2:1 at y=320, got ${renderedContrast.toFixed(2)}`,
  );
});

test("a pinned redraw keeps the existing cover when its artist photo is unavailable", async () => {
  await fs.writeFile(outputPath, "existing cover");
  vi.mocked(imageService.getArtistImage).mockRejectedValue(new Error("offline"));
  await assert.rejects(
    generator.writeGeneratedPlaylistArtwork({
      outputPath,
      title: "Renamed",
      artists: [{ artistName: "Artist" }],
      pick: { style: "artist", artistKey: "artist", color: 0 },
      keepPhoto: true,
    }),
    /photo unavailable/,
  );
  assert.equal(await fs.readFile(outputPath, "utf8"), "existing cover");
});

test("the app that runs the server can draw the title", async () => {
  const requests: unknown[] = [];
  const drawn = await sharp({
    create: { width: 80, height: 60, channels: 4, background: "#ff0000" },
  })
    .png()
    .toBuffer();
  const app = net.createServer({ allowHalfOpen: true }, (socket) => {
    let request = "";
    socket.on("data", (chunk) => (request += chunk.toString("utf8")));
    socket.on("end", () => {
      requests.push(JSON.parse(request));
      socket.end(drawn);
    });
  });
  const socketPath = path.join(state.dataDir, "text.sock");
  await new Promise<void>((resolve) => app.listen(socketPath, resolve));
  vi.stubEnv("AURRAL_TEXT_SOCKET", socketPath);
  try {
    const cover = await renderPlaylistCover({ title: "夜 & Day", layout: "plain" });
    const { data, info } = await sharp(cover).raw().toBuffer({ resolveWithObject: true });
    const red = Array.from({ length: data.length / info.channels }, (_, pixel) =>
      data.subarray(pixel * info.channels, pixel * info.channels + 3),
    ).filter(([r = 0, g = 0, b = 0]) => r > 200 && g < 60 && b < 60).length;
    assert.ok(red > 80 * 60 * 0.9, `${red} red pixels`);
  } finally {
    vi.unstubAllEnvs();
    await new Promise((resolve) => app.close(resolve));
  }
  assert.ok(
    requests.some(
      (request) =>
        JSON.stringify(Object.keys(request as object).sort()) ===
          '["color","fontFile","letterSpacing","size","text"]' &&
        (request as { text: string }).text === "夜 & Day",
    ),
  );
});
