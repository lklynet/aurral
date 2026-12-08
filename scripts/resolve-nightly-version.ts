#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { appendFile } from "node:fs/promises";
import {
  compareNightlyVersions,
  compareReleaseVersions,
  nightlyAppVersion,
  normalizeReleaseVersion,
  parseNightlyVersion,
  selectLatestRelease,
} from "../lib/release-version.ts";

function git(...args: string[]) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function toLines(value: string) {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function utcDateStamp(now = new Date()) {
  const year = String(now.getUTCFullYear());
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  const day = String(now.getUTCDate()).padStart(2, "0");
  return `${year}${month}${day}`;
}

export function selectPreviousNightlyBaseTag(allTags: string[], currentTag: string) {
  const latestStable = selectLatestRelease(allTags);
  const latestNightly = allTags
    .filter((tag) => tag !== currentTag)
    .map((tag) => ({ tag, parsed: parseNightlyVersion(tag) }))
    .filter(
      (
        entry,
      ): entry is { tag: string; parsed: NonNullable<ReturnType<typeof parseNightlyVersion>> } =>
        entry.parsed !== null && entry.parsed.major !== undefined,
    )
    .sort((left, right) => compareNightlyVersions(right.parsed, left.parsed))[0];

  if (latestNightly) {
    const nightlyCore = `${latestNightly.parsed.major}.${latestNightly.parsed.minor}.${latestNightly.parsed.patch}`;
    if (!latestStable || compareReleaseVersions(nightlyCore, latestStable.parsed) > 0) {
      return latestNightly.tag;
    }
  }
  return latestStable?.tagName ?? "";
}

if (import.meta.main) {
  const runNumber = Number(process.env.GITHUB_RUN_NUMBER);
  if (!Number.isInteger(runNumber) || runNumber < 1) {
    throw new Error(`Invalid GITHUB_RUN_NUMBER: ${process.env.GITHUB_RUN_NUMBER ?? ""}`);
  }
  const sha = String(process.env.GITHUB_SHA || "").trim();
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) {
    throw new Error(`Invalid GITHUB_SHA: ${sha}`);
  }
  const date = String(process.env.NIGHTLY_DATE || utcDateStamp()).trim();
  if (!/^\d{8}$/.test(date)) {
    throw new Error(`Invalid NIGHTLY_DATE: ${date}`);
  }

  const allTags = toLines(git("tag", "--list", "v*"));
  const version = nightlyAppVersion(runNumber, allTags, date);
  const tag = `v${normalizeReleaseVersion(version)}`;
  const shortSha = sha.slice(0, 7);
  const releaseName = `Aurral Nightly ${version} (${shortSha})`;
  const previousTag = selectPreviousNightlyBaseTag(allTags, tag);

  console.log(`Nightly ${version} (tag ${tag}, previous ${previousTag || "none"}).`);

  if (process.env.GITHUB_OUTPUT) {
    const lines = [
      `version=${version}`,
      `tag=${tag}`,
      `release_name=${releaseName}`,
      `previous_tag=${previousTag}`,
    ];
    await appendFile(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`, "utf8");
  }
}
