import { gzipSync } from "node:zlib";
import { expect, test } from "vite-plus/test";
import { pageBytes } from "./assets.ts";

test("a route pays once for each local script, stylesheet and preload plus its HTML", () => {
  const html = `<script src="/theme.js"></script>
    <script type="module" src="/main.js"></script>
    <link rel="modulepreload" href="/main.js">
    <link href="/route.js?v=1" rel="modulepreload">
    <link rel="stylesheet" href="/route.css">
    <link rel="icon" href="/favicon.svg">
    <script src="https://other.example/no.js"></script>`;
  const assets = new Map([
    ["/theme.js", 1],
    ["/main.js", 2],
    ["/route.js", 4],
    ["/route.css", 8],
  ]);
  expect(pageBytes(html, assets)).toBe(gzipSync(html, { level: 9 }).length + 15);
  assets.delete("/route.js");
  expect(() => pageBytes(html, assets)).toThrow("route.js");
  expect(() => pageBytes("<title>unbuilt</title>", assets)).toThrow("No scripts");
});
