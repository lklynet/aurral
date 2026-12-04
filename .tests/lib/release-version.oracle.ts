/**
 * This oracle owns stable and nightly version parsing, comparison, next-version
 * suggestion, and release tag resolution in `lib/release-version.ts`.
 *
 * ```ts
 * parseReleaseVersion("v1.2.3")    // → { major: 1, minor: 2, patch: 3, label: "1.2.3" }
 * parseReleaseVersion("vv1.2.3")   // → null (double v prefix rejected)
 * compareReleaseVersions("1.2.0", "1.10.0") // → < 0 (numeric, not lexical)
 * suggestNextVersion(["v1.2.3"], ["feat!: break"]) // → "2.0.0"
 * ```
 *
 * Why did `"vv1.2.3"` parse as a stable release? `normalizeReleaseVersion`
 * stripped one leading `v`, and `RELEASE_TAG_RE` still had `^v?`, allowing a
 * second `v` through and producing `tagName: "vv1.2.3"`.
 *
 * For every version string, `parseReleaseVersion` accepts at most one leading
 * lowercase `v` followed by `major.minor.patch` digits; `compareReleaseVersions`
 * is antisymmetric and transitive on valid versions; `selectLatestRelease`
 * picks the highest stable version; `suggestNextVersion` bumps major on `!`,
 * minor on `feat`, else patch; `releaseChannel` returns `"stable"`,
 * `"nightly"`, or `null` (`lib/release-version.ts`; Decision by Lee (GitHub
 * lklynet) via Sol review, 2026-12-04).
 *
 * Limits: `resolveNextRelease` error messages are checked for throw vs return.
 */

import fc from "fast-check";
import { differs, oracleProperty, pass, violation, type Observation } from "@tanstack/oracles";
import {
  compareReleaseVersions,
  extractReleaseNoteItems,
  nightlyAppVersion,
  parseNightlyVersion,
  parseReleaseVersion,
  releaseChannel,
  resolveNextRelease,
  selectLatestRelease,
  suggestNextVersion,
  versionLabel,
} from "../../lib/release-version.ts";

function readError(observations: ReadonlyArray<Observation>): string | null {
  const entry = observations.find((o) => o.checkpoint === "error");
  return typeof entry?.value === "string" ? entry.value : null;
}

function readObs<T>(observations: ReadonlyArray<Observation>, checkpoint: string): T | undefined {
  return observations.find((o) => o.checkpoint === checkpoint)?.value as T | undefined;
}

type VersionHistory = {
  prefix: "" | "v" | "vv" | "V";
  major: number;
  minor: number;
  patch: number;
  otherMajor: number;
  otherMinor: number;
  otherPatch: number;
  commit: string;
};

const versionArb: fc.Arbitrary<VersionHistory> = fc.record({
  prefix: fc.constantFrom("" as const, "v" as const, "vv" as const, "V" as const),
  major: fc.integer({ min: 0, max: 15 }),
  minor: fc.integer({ min: 0, max: 15 }),
  patch: fc.integer({ min: 0, max: 15 }),
  otherMajor: fc.integer({ min: 0, max: 15 }),
  otherMinor: fc.integer({ min: 0, max: 15 }),
  otherPatch: fc.integer({ min: 0, max: 15 }),
  commit: fc.constantFrom("fix: typo", "feat(ui): add button", "feat!: breaking", "chore: bump"),
});

oracleProperty({
  id: "release-version-contract",
  owns: [
    "lib/release-version.ts#normalizeReleaseVersion",
    "lib/release-version.ts#parseReleaseVersion",
    "lib/release-version.ts#compareReleaseVersions",
    "lib/release-version.ts#selectLatestRelease",
    "lib/release-version.ts#parseNightlyVersion",
    "lib/release-version.ts#versionLabel",
    "lib/release-version.ts#nightlyAppVersion",
    "lib/release-version.ts#releaseChannel",
    "lib/release-version.ts#extractReleaseNoteItems",
    "lib/release-version.ts#suggestNextVersion",
    "lib/release-version.ts#resolveNextRelease",
  ],
  law: {
    statement:
      "For every version string, parseReleaseVersion accepts at most one leading lowercase v followed by major.minor.patch; compareReleaseVersions is numeric and antisymmetric; suggestNextVersion bumps major on breaking, minor on feat, else patch.",
    authority:
      "lib/release-version.ts; Decision by Lee (GitHub lklynet) via Sol review, 2026-12-04",
    limits: "Non-negative integer version components.",
  },
  histories: {
    arbitrary: versionArb,
    runs: 100,
    fixedSeeds: [20261204],
    states: ["double-v-rejected", "breaking-major-bump", "feat-minor-bump"],
    constructed: [
      {
        name: "double-v-rejected-and-breaking-bump",
        enters: ["double-v-rejected", "breaking-major-bump"],
        build: (): VersionHistory => ({
          prefix: "vv",
          major: 1,
          minor: 2,
          patch: 3,
          otherMajor: 1,
          otherMinor: 10,
          otherPatch: 0,
          commit: "feat!: breaking",
        }),
      },
      {
        name: "valid-v-and-feat-bump",
        enters: ["feat-minor-bump"],
        build: (): VersionHistory => ({
          prefix: "v",
          major: 2,
          minor: 0,
          patch: 1,
          otherMajor: 1,
          otherMinor: 9,
          otherPatch: 9,
          commit: "feat(ui): add button",
        }),
      },
    ],
  },
  model: (h) => {
    const valid = h.prefix === "" || h.prefix === "v";
    const cmp = h.major - h.otherMajor || h.minor - h.otherMinor || h.patch - h.otherPatch;
    const sign = (n: number) => (n > 0 ? 1 : n < 0 ? -1 : 0);
    const next = h.commit.includes("!:")
      ? `${h.otherMajor + 1}.0.0`
      : h.commit.startsWith("feat")
        ? `${h.otherMajor}.${h.otherMinor + 1}.0`
        : `${h.otherMajor}.${h.otherMinor}.${h.otherPatch + 1}`;
    return {
      parsedOk: valid,
      channel: valid ? "stable" : null,
      cmpSign: valid ? sign(cmp) : 0,
      reverseSign: valid ? sign(-cmp) : 0,
      nextVersion: next,
      nightlyLabel: "abcdef1",
      nightlyApp: `${h.otherMajor}.${h.otherMinor}.${h.otherPatch + 1}-nightly.42`,
      noteCount: 1,
      reusedTag: true,
    };
  },
  reached: (h) => {
    const states: Array<string> = [];
    if (h.prefix === "vv") states.push("double-v-rejected");
    if (h.commit.includes("!:")) states.push("breaking-major-bump");
    if (h.commit.startsWith("feat(")) states.push("feat-minor-bump");
    return states;
  },
  driver: (h, observe) => {
    try {
      const a = `${h.prefix}${h.major}.${h.minor}.${h.patch}`;
      const b = `v${h.otherMajor}.${h.otherMinor}.${h.otherPatch}`;
      const parsed = parseReleaseVersion(a);
      selectLatestRelease([a, b]);
      parseNightlyVersion("nightly.42+abcdef1");
      const cmp = compareReleaseVersions(a, b);
      const rev = compareReleaseVersions(b, a);
      const sign = (n: number) => (n > 0 ? 1 : n < 0 ? -1 : 0);
      const resolved = resolveNextRelease({
        targetVersion: b,
        allTags: [b],
        headTags: [b],
      });
      observe("out", {
        parsedOk: parsed !== null,
        channel: releaseChannel(a),
        cmpSign: sign(cmp),
        reverseSign: sign(rev),
        nextVersion: suggestNextVersion([b], [h.commit]),
        nightlyLabel: versionLabel("nightly.42+abcdef1"),
        nightlyApp: nightlyAppVersion(42, [b]),
        noteCount: extractReleaseNoteItems("- Added feature in https://example.com").length,
        reusedTag: resolved.reusedExistingTag,
      });
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_h, observations, expected) => {
    const err = readError(observations);
    if (err !== null) return violation("error", `unexpected throw: ${err}`, "release-version");
    return differs("out", "release-version", readObs(observations, "out"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "double-v-accepted-rejected",
      law: "release-version",
      history: { constructed: "double-v-rejected-and-breaking-bump" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "out" && obs.value && typeof obs.value === "object"
            ? { ...obs, value: { ...(obs.value as Record<string, unknown>), parsedOk: true } }
            : obs,
        ),
    },
  ],
});
