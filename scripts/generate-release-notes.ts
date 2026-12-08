#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { rename, writeFile } from "node:fs/promises";
import { isRecord } from "../lib/isRecord.ts";

const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const MAX_HIGHLIGHTS = 7;

const SUMMARY_INSTRUCTIONS = `Write up to 7 bullet points for the Aurral update popover.

Give a feature a bullet only when it lets users do something they could not do before, removes a real limitation they hit in normal use, or cuts meaningful steps or wait time from a common task. Judge the outcome regardless of commit prefix.

Lead with new capabilities. Give a bug fix its own bullet only when it fixes lost data or a broken workflow users hit in normal use. Leave isolated failures, cosmetic polish, and routine fixes in the remaining count. Skip internal work, docs, tests, CI, and dependency bumps. Group commits only when they deliver the same user outcome. Stop when qualifying changes run out, even if that leaves zero bullets.

Each bullet has a short feature name ("label", plain text, no final period) and one sentence of at most 20 words ("detail") saying what the user can do or what now works. Use product names people see in Aurral and leave out implementation details. No PR numbers or em dashes.

Return JSON: { "highlights": [{ "label": string, "detail": string, "commits": number[] }] } where "commits" lists the 1-based bracketed input numbers covered by each highlight.`;

export type ReleaseCommit = {
  subject: string;
  author: string;
};

export type ReleaseHighlight = {
  label: string;
  detail: string;
  commits: number[];
};

const SKIP_PREFIX_RE = /^(?:test|tests|ci|docs|chore|build|refactor|style)(?:\([^)]*\))?:/i;

function isUserFacingCommit(commit: ReleaseCommit) {
  return !SKIP_PREFIX_RE.test(commit.subject.trim());
}

export function formatReleaseSummary(
  commits: readonly ReleaseCommit[],
  selected: readonly ReleaseHighlight[],
) {
  const highlights = selected.slice(0, MAX_HIGHLIGHTS);
  const covered = new Set<number>();
  for (const highlight of highlights) {
    for (const id of highlight.commits) {
      if (!Number.isInteger(id) || id < 1 || id > commits.length) return null;
      covered.add(id);
    }
  }
  const bullets = highlights.map(({ label, detail }) => {
    const cleanLabel = label.trim().replace(/\.+$/, "");
    const cleanDetail = detail.trim();
    return `- **${cleanLabel}.** ${cleanDetail}`;
  });
  const remaining = commits.length - covered.size;
  const parts: string[] = [];
  if (bullets.length > 0) parts.push(bullets.join("\n"));
  if (remaining > 0) {
    const noun = remaining === 1 ? "bug fix or improvement" : "bug fixes and improvements";
    parts.push(`### Plus ${remaining} more ${noun}.`);
  }
  return parts.join("\n\n");
}

export function assembleReleaseNotes(
  version: string,
  commitCount: number,
  contributorCount: number,
  summary: string,
  fullChangelog: string,
) {
  const changeWord = commitCount === 1 ? "change" : "changes";
  const authorWord = contributorCount === 1 ? "contributor" : "contributors";
  const header = `**v${version.replace(/^v/, "")}** · ${commitCount} ${changeWord} from ${contributorCount} ${authorWord}`;
  const sections = [header];
  if (summary.trim()) sections.push(summary.trim());
  sections.push(
    `<details>\n<summary>Full changelog</summary>\n\n${fullChangelog.trim()}\n\n</details>`,
  );
  return `${sections.join("\n\n")}\n`;
}

function readCommits(previousTag: string, ref: string): ReleaseCommit[] {
  const range = previousTag ? `${previousTag}..${ref}` : ref;
  const raw = execFileSync("git", ["log", "--no-merges", "--format=%s%x1f%an", range], {
    encoding: "utf8",
  }).trim();
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .map((line) => {
      const [subject = "", author = ""] = line.split("\x1f");
      return { subject: subject.trim(), author: author.trim() };
    })
    .filter((entry) => entry.subject.length > 0);
}

function readFullChangelog(repository: string, tag: string, ref: string, previousTag: string) {
  const args = [
    "api",
    `repos/${repository}/releases/generate-notes`,
    "-f",
    `tag_name=${tag}`,
    "-f",
    `target_commitish=${ref}`,
  ];
  if (previousTag) args.push("-f", `previous_tag_name=${previousTag}`);
  const parsed: unknown = JSON.parse(execFileSync("gh", args, { encoding: "utf8" }));
  if (!isRecord(parsed) || typeof parsed.body !== "string") {
    throw new Error("GitHub generate-notes returned no body");
  }
  return parsed.body;
}

function parseHighlights(rawJson: string): ReleaseHighlight[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.highlights)) return null;
  const valid: ReleaseHighlight[] = [];
  for (const item of parsed.highlights) {
    if (
      !isRecord(item) ||
      typeof item.label !== "string" ||
      typeof item.detail !== "string" ||
      !Array.isArray(item.commits) ||
      !item.commits.every((id): id is number => typeof id === "number" && Number.isInteger(id))
    ) {
      return null;
    }
    valid.push({ label: item.label, detail: item.detail, commits: item.commits });
  }
  return valid;
}

async function summarizeWithGemini(
  apiKey: string,
  model: string,
  commits: readonly ReleaseCommit[],
) {
  const candidates = commits
    .map((commit, index) => ({ id: index + 1, commit }))
    .filter(({ commit }) => isUserFacingCommit(commit));
  if (candidates.length === 0) return [];
  const prompt = candidates.map(({ id, commit }) => `[${id}] ${commit.subject}`).join("\n");
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SUMMARY_INSTRUCTIONS }] },
      contents: [
        { role: "user", parts: [{ text: `Choose highlights from these commits:\n${prompt}` }] },
      ],
      generationConfig: { responseMimeType: "application/json" },
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    console.warn(`Gemini API returned ${response.status} for model ${model}.`);
    return null;
  }
  const body: unknown = await response.json();
  if (!isRecord(body) || !Array.isArray(body.candidates)) return null;
  const first: unknown = body.candidates[0];
  if (!isRecord(first) || !isRecord(first.content) || !Array.isArray(first.content.parts)) {
    return null;
  }
  const text = first.content.parts
    .filter((part): part is { text: string } => isRecord(part) && typeof part.text === "string")
    .map((part) => part.text)
    .join("")
    .trim();
  return text ? parseHighlights(text) : null;
}

function readConfig() {
  const env = (key: string, fallback = "") => String(process.env[key] || fallback).trim();
  const tag = env("RELEASE_TAG");
  return {
    apiKey: env("GEMINI_API_KEY"),
    repository: env("GITHUB_REPOSITORY"),
    tag,
    ref: env("RELEASE_REF", env("GITHUB_SHA", "HEAD")),
    previousTag: env("PREVIOUS_TAG"),
    version: env("RELEASE_VERSION", tag),
    output: env("RELEASE_NOTES_OUTPUT"),
    model: env("GEMINI_MODEL", DEFAULT_MODEL),
  };
}

async function main() {
  const cfg = readConfig();
  if (!cfg.apiKey) {
    console.log("GEMINI_API_KEY not set; leaving GitHub's generated notes in place.");
    return;
  }
  if (!cfg.repository || !cfg.tag || !cfg.output) {
    throw new Error("GITHUB_REPOSITORY, RELEASE_TAG, and RELEASE_NOTES_OUTPUT are required.");
  }

  const commits = readCommits(cfg.previousTag, cfg.ref);
  if (commits.length === 0) {
    console.log("No commits in range; leaving GitHub's generated notes in place.");
    return;
  }

  const fullChangelog = readFullChangelog(cfg.repository, cfg.tag, cfg.ref, cfg.previousTag);
  const highlights = await summarizeWithGemini(cfg.apiKey, cfg.model, commits);
  const summary = highlights ? formatReleaseSummary(commits, highlights) : null;
  if (summary === null) {
    console.log("Could not generate summary; leaving GitHub's generated notes in place.");
    return;
  }

  const contributors = new Set(commits.map((commit) => commit.author).filter(Boolean)).size || 1;
  const notes = assembleReleaseNotes(
    cfg.version,
    commits.length,
    contributors,
    summary,
    fullChangelog,
  );
  await writeFile(`${cfg.output}.tmp`, notes, "utf8");
  await rename(`${cfg.output}.tmp`, cfg.output);
  console.log(
    `Wrote release notes to ${cfg.output} (${commits.length} commits, ${highlights?.length ?? 0} highlights).`,
  );
}

if (import.meta.main) {
  await main();
}
