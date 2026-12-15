import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import { lintCss } from "../../frontend/scripts/lint-ui-css.mts";
import { requireFixture } from "../playlists/fixtures.ts";

const tokenNames = new Set([
  "--aurral-surface",
  "--aurral-text",
  "--aurral-border",
  "--aurral-ring",
  "--aurral-shadow-popover",
  "--aurral-white",
  "--aurral-gray",
  "--aurral-gray-light",
]);

test("allows canonical token definitions and valid Aurral token references", () => {
  const findings = lintCss(
    `
    :root {
      --aurral-surface: light-dark(#fff, #111);
      --aurral-text: light-dark(#171717, #f5f5f5);
    }
    .card {
      background: var(--aurral-surface);
      color: var(--aurral-text);
      border-color: var(--aurral-border);
    }
  `,
    { filePath: "tokens.css", tokenNames },
  );

  assert.deepEqual([...findings], []);
});

test("does not treat color words inside Aurral token names as hard-coded colors", () => {
  const findings = lintCss(
    `
    .card {
      color: var(--aurral-white);
      border-color: var(--aurral-gray-light);
      box-shadow: var(--aurral-gray);
    }
  `,
    { filePath: "card.css", tokenNames },
  );

  assert.deepEqual([...findings], []);
});

test("reports hard-coded theme colors with property-matched token suggestions", () => {
  const findings = lintCss(
    `
    .card {
      color: #fff;
      background: rgb(0 0 0 / 0.5);
      border: 1px solid gold;
      border-color: rgba(255, 255, 255, 0.2);
      outline: 2px solid blue;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.2);
    }
  `,
    { filePath: "card.css", tokenNames },
  );

  assert.deepEqual(
    findings.map(({ line, ruleId, suggestion }) => ({ line, ruleId, suggestion })),
    [
      { line: 3, ruleId: "aurral/no-hard-coded-color", suggestion: "--aurral-text" },
      { line: 4, ruleId: "aurral/no-hard-coded-color", suggestion: "--aurral-surface" },
      { line: 5, ruleId: "aurral/no-hard-coded-color", suggestion: "--aurral-border" },
      { line: 6, ruleId: "aurral/no-hard-coded-color", suggestion: "--aurral-border" },
      { line: 7, ruleId: "aurral/no-hard-coded-color", suggestion: "--aurral-ring" },
      { line: 8, ruleId: "aurral/no-hard-coded-color", suggestion: "--aurral-shadow-popover" },
    ],
  );
  assert.match(requireFixture(findings[0]).message, /card\.css:3/);
  assert.match(requireFixture(findings[0]).message, /var\(--aurral-text\)/);
});

test("reports undefined Aurral variables at the reference line", () => {
  const findings = lintCss(
    `
    .card {
      background: var(--aurral-surfce);
    }
  `,
    { filePath: "card.css", tokenNames },
  );

  assert.deepEqual(findings, [
    {
      filePath: "card.css",
      line: 3,
      ruleId: "aurral/no-undefined-token",
      suggestion: "--aurral-surface",
      message: "card.css:3 uses undefined Aurral token --aurral-surfce; use var(--aurral-surface).",
    },
  ]);
});

test("allows runtime artwork colors and geometry variables", () => {
  const findings = lintCss(
    `
    .artwork {
      background: var(--artwork-color);
      color: var(--artwork-text-color);
      width: var(--progress-width);
      transform: translateX(var(--thumb-offset));
    }
  `,
    { filePath: "artwork.css", tokenNames },
  );

  assert.deepEqual([...findings], []);
});

test("catches hard-coded colors hidden behind local custom properties", () => {
  const findings = lintCss(
    `
    .card {
      --card-copy: white;
      color: var(--card-copy);
    }
  `,
    { filePath: "card.css", tokenNames },
  );

  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.line, 3);
  assert.equal(findings[0]?.suggestion, "--aurral-text");
});

test("reports malformed stylesheets as source-located findings", () => {
  const findings = lintCss(":root { color: #fff;", {
    filePath: "broken.css",
    tokenNames,
  });

  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.ruleId, "aurral/css-parse-error");
  assert.match(findings[0].message, /broken\.css:1/);
});

const ruleFindings = (
  findings: {
    filePath: string;
    line: number;
    ruleId: string;
    suggestion: string | null;
    message: string;
  }[],
  ruleId: string,
) => findings.filter((finding) => finding.ruleId === ruleId).map(({ line }) => line);

test("reports raw motion durations and easings outside the motion tokens", () => {
  const findings = lintCss(
    `
    :root {
      --aurral-duration-fast: 150ms;
      --aurral-ease-standard: cubic-bezier(0.2, 0, 0, 1);
    }
    .card {
      transition: opacity 0.2s ease;
      transition-timing-function: cubic-bezier(0.22, 1, 0.36, 1);
      animation: fade-in 200ms ease-out;
      transition: opacity var(--aurral-duration-fast) var(--aurral-ease-standard);
      transition: none;
      transition-delay: 0s;
      animation: loader 1.6s var(--aurral-ease-standard) -0.4s infinite;
      transition-duration: 0.01ms;
    }
  `,
    { filePath: "card.css", tokenNames },
  );

  assert.deepEqual(ruleFindings(findings, "aurral/no-raw-motion"), [7, 8, 9]);
});

test("flags easing keywords in looping animations while allowing their cycle length", () => {
  const findings = lintCss(
    `
    .loader {
      animation: loader 1.6s ease-in-out infinite;
    }
  `,
    { filePath: "loader.css", tokenNames },
  );

  assert.deepEqual(ruleFindings(findings, "aurral/no-raw-motion"), [3]);
});

test("reports raw z-index numbers outside the layer tokens", () => {
  const findings = lintCss(
    `
    :root {
      --aurral-z-popover: 60;
    }
    .menu {
      z-index: 95 !important;
      z-index: 1;
      z-index: var(--aurral-z-popover);
      z-index: calc(var(--aurral-z-popover) + 1);
      z-index: auto;
      z-index: var(--local-layer);
    }
  `,
    { filePath: "menu.css", tokenNames },
  );

  assert.deepEqual(ruleFindings(findings, "aurral/no-raw-z-index"), [6, 7, 11]);
});

test("reports viewport-height units that ignore mobile browser toolbars", () => {
  const findings = lintCss(
    `
    .shell {
      height: 100vh;
      max-height: min(32rem, calc(100vh - 6rem));
      min-height: 100dvh;
      top: 35svh;
      width: 50vw;
    }
  `,
    { filePath: "shell.css", tokenNames },
  );

  assert.deepEqual(ruleFindings(findings, "aurral/no-vh"), [3, 4]);
});

test("reports hover styles that would stick after a tap on touch screens", () => {
  const findings = lintCss(
    `
    .card:hover {
      background: var(--aurral-surface);
    }
    .card:focus-visible,
    .card:is(:hover, .is-open) {
      background: var(--aurral-surface);
    }
    @media (max-width: 767px) {
      .card:hover {
        background: var(--aurral-surface);
      }
    }
    @media (hover: hover) and (pointer: fine) {
      .card:hover {
        background: var(--aurral-surface);
      }
      @media (max-width: 767px) {
        .row:hover {
          background: var(--aurral-surface);
        }
      }
    }
    .card:focus-visible {
      background: var(--aurral-surface);
    }
  `,
    { filePath: "card.css", tokenNames },
  );

  assert.deepEqual(ruleFindings(findings, "aurral/no-ungated-hover"), [2, 5, 10]);
});

test("keeps type, tracking, and radius on the Aurral scale", () => {
  const findings = lintCss(
    `
    .card {
      font-size: var(--aurral-font-sm);
      font-size: max(var(--aurral-font-md), 1em) !important;
      font-size: inherit;
      font-size: 13px;
      font-size: 0.9rem;
      font-weight: 600;
      font-weight: 800;
      font-family: var(--font-mono);
      font-family: Arial, sans-serif;
      letter-spacing: var(--aurral-tracking-title);
      letter-spacing: 0;
      letter-spacing: 0.08em;
      border-radius: var(--aurral-radius-sm);
      border-radius: 0 var(--aurral-radius-xs) var(--aurral-radius-xs) 0;
      border-radius: calc(var(--aurral-radius-sm) - 2px);
      border-radius: 50%;
      border-radius: 10px;
      border-top-left-radius: 0.5rem;
      font-weight: var(--aurral-weight-title);
      font-weight: var(--aurral-weight-display);
    }
  `,
    { filePath: "card.css", tokenNames },
  );

  assert.deepEqual(ruleFindings(findings, "aurral/design-scale"), [6, 7, 9, 11, 14, 19, 20]);
});

test("allows looping motion only for playback and loader indicators", () => {
  const findings = lintCss(
    `
    .indicator {
      animation: track-playing-bar 0.9s var(--aurral-ease-in-out) infinite alternate;
      animation: shimmer 1.2s var(--aurral-ease-in-out) infinite;
      animation-iteration-count: infinite;
      animation: fade-in var(--aurral-duration-base) var(--aurral-ease-out);
      animation: wrapped-spin var(--spin) var(--aurral-ease-linear) infinite paused;
    }
  `,
    { filePath: "indicator.css", tokenNames },
  );

  assert.deepEqual(ruleFindings(findings, "aurral/design-scale"), [4, 5]);
});

test("lets Wrapped posters set their own type but not loop motion", () => {
  const findings = lintCss(
    `
    .wrapped-word {
      font-family: "Wrapped Display", var(--font-sans);
      font-size: 46cqw;
      font-weight: 900;
      letter-spacing: -0.04em;
      border-radius: 1cqw;
      animation: shimmer 1.2s var(--aurral-ease-in-out) infinite;
    }
  `,
    { filePath: "frontend/src/pages/wrapped.css", tokenNames },
  );

  assert.deepEqual(ruleFindings(findings, "aurral/design-scale"), [8]);
});

test("rejects backdrop blur and uppercase text-transform in stylesheets", () => {
  const findings = lintCss(
    `
    .popover {
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(8px);
      backdrop-filter: none;
      text-transform: uppercase;
      text-transform: none;
      text-transform: capitalize;
    }
  `,
    { filePath: "popover.css", tokenNames },
  );

  assert.deepEqual(ruleFindings(findings, "aurral/no-backdrop-blur"), [3, 4]);
  assert.deepEqual(ruleFindings(findings, "aurral/no-uppercase-label"), [6]);
});
