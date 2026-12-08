import { readFile } from "node:fs/promises";
import { env, github } from "./github.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseLabelNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new Error("Invalid GitHub pull_request labels payload");
  return raw.map((label) => {
    if (!isRecord(label) || typeof label.name !== "string") {
      throw new Error("Invalid GitHub pull_request label entry");
    }
    return label.name;
  });
}

function parsePullRequestEvent(raw: unknown) {
  const pr = isRecord(raw) && isRecord(raw.pull_request) ? raw.pull_request : null;
  if (
    !pr ||
    typeof pr.number !== "number" ||
    typeof pr.title !== "string" ||
    typeof pr.additions !== "number" ||
    typeof pr.deletions !== "number"
  ) {
    throw new Error("Invalid GitHub pull_request event payload");
  }
  return {
    number: pr.number,
    title: pr.title,
    additions: pr.additions,
    deletions: pr.deletions,
    labels: parseLabelNames(pr.labels),
  };
}

const TYPE_LABELS = new Map([
  ["feat", "enhancement"],
  ["fix", "bug"],
  ["docs", "documentation"],
]);
const SIZE_LABELS = [
  { below: 10, label: "size:XS" },
  { below: 30, label: "size:S" },
  { below: 100, label: "size:M" },
  { below: 500, label: "size:L" },
  { below: 1000, label: "size:XL" },
  { below: Infinity, label: "size:XXL" },
];

const {
  number,
  title,
  additions,
  deletions,
  labels: current,
} = parsePullRequestEvent(JSON.parse(await readFile(env("GITHUB_EVENT_PATH"), "utf8")));

const type = /^(\w+)(?:\([^)]*\))?!?:\s/.exec(title)?.[1]?.toLowerCase();
const typeLabel = type ? TYPE_LABELS.get(type) : undefined;
const sizeLabel = SIZE_LABELS.find(({ below }) => additions + deletions < below)?.label;
const managed = [...SIZE_LABELS.map(({ label }) => label), ...(type ? TYPE_LABELS.values() : [])];
const wanted = [sizeLabel, typeLabel].filter((label) => label !== undefined);

const add = wanted.filter((label) => !current.includes(label));
const remove = current.filter((label) => managed.includes(label) && !wanted.includes(label));

const path = `/repos/${env("GITHUB_REPOSITORY")}/issues/${number}/labels`;
if (add.length) await github(path, { method: "POST", body: JSON.stringify({ labels: add }) });
for (const label of remove) {
  await github(`${path}/${encodeURIComponent(label)}`, { method: "DELETE" });
}
console.log(
  `#${number}: added ${add.join(", ") || "nothing"}, removed ${remove.join(", ") || "nothing"}.`,
);
