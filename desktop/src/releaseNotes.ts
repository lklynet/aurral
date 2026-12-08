import type { DesktopUpdateReleaseNote, UpdateChannel } from "../../lib/desktop.ts";
import { isRecord } from "../../lib/isRecord.ts";
import { releaseChannel, releaseDateFromVersion } from "../../lib/release-version.ts";

const MAX_RELEASE_NOTE_GROUPS = 6;
const MAX_RELEASE_NOTE_ITEMS_PER_GROUP = 8;
const MAX_RELEASE_NOTE_ITEM_LENGTH = 260;

const HTML_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["apos", "'"],
  ["gt", ">"],
  ["lt", "<"],
  ["nbsp", " "],
  ["quot", '"'],
]);

function decodeCodePoint(codePoint: number, entity: string) {
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
    return `&${entity};`;
  }
  return String.fromCodePoint(codePoint);
}

function decodeHtmlEntities(input: string) {
  return input.replace(/&([a-zA-Z]+|#\d+|#x[0-9a-fA-F]+);/g, (_, entity: string) => {
    const named = HTML_ENTITIES.get(entity);
    if (named) return named;
    if (entity.startsWith("#x")) {
      return decodeCodePoint(Number.parseInt(entity.slice(2), 16), entity);
    }
    if (entity.startsWith("#")) {
      return decodeCodePoint(Number.parseInt(entity.slice(1), 10), entity);
    }
    return `&${entity};`;
  });
}

function stripHtmlTags(input: string) {
  let out = "";
  let inTag = false;
  for (const ch of input) {
    if (ch === "<") inTag = true;
    else if (ch === ">") inTag = false;
    else if (!inTag) out += ch;
  }
  return out;
}

function stripMarkup(input: string, keepBold = false) {
  const withoutTags = stripHtmlTags(
    input
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<li\b[^>]*>/gi, "\n- ")
      .replace(/<h([1-6])\b[^>]*>/gi, (_, level: string) => `\n${"#".repeat(Number(level))} `)
      .replace(/<\/(?:p|div|li|h[1-6]|ul|ol|blockquote)>/gi, "\n")
      .replace(/<\/?(?:strong|b)\b[^>]*>/gi, "**"),
  );
  const markdown = decodeHtmlEntities(withoutTags.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1"));
  return keepBold ? markdown : markdown.replace(/\*\*([^*]+)\*\*/g, "$1");
}

function truncateItem(item: string) {
  if (item.length <= MAX_RELEASE_NOTE_ITEM_LENGTH) return item;
  return `${item.slice(0, MAX_RELEASE_NOTE_ITEM_LENGTH - 3).trimEnd()}...`;
}

function normalizeLine(line: string) {
  return line
    .toLowerCase()
    .replace(/[*_`#]/g, "")
    .trim();
}

function isIgnoredLine(line: string) {
  const normalized = normalizeLine(line);
  return (
    normalized === "" ||
    normalized === "what's changed" ||
    normalized === "whats changed" ||
    normalized === "what's new" ||
    normalized.startsWith("compare: ") ||
    normalized.includes("/compare/") ||
    /^full changelog: \S+\.\.\.\S+$/.test(normalized)
  );
}

function isStopLine(normalized: string) {
  return (
    normalized === "new contributors" ||
    normalized === "full changelog" ||
    normalized.startsWith("full changelog:")
  );
}

type ExtractedReleaseNote = Omit<DesktopUpdateReleaseNote, "version" | "releasedAt">;

function extractGeneratedSummary(summary: string): ExtractedReleaseNote {
  let stats: string | undefined;
  let footer: string | undefined;
  const intro: string[] = [];
  const items: string[] = [];
  for (const rawLine of stripMarkup(summary, true).split("\n")) {
    const line = rawLine.trim().replace(/\s+/g, " ");
    const plain = line.replace(/\*\*([^*]+)\*\*/g, "$1");
    if (/^### Plus \d+ more /.test(plain)) {
      footer = plain.slice(4);
      continue;
    }
    if (plain === "" || /^#{1,6}\s+/.test(plain)) continue;
    if (stats === undefined && /^v\S+ · /.test(plain)) {
      stats = plain.slice(plain.indexOf(" · ") + 3);
      continue;
    }
    if (/^[-*+]\s+/.test(line)) {
      items.push(truncateItem(line.replace(/^[-*+]\s+/, "")));
    } else {
      intro.push(plain);
    }
  }
  return {
    items,
    totalItems: items.length,
    ...(intro.length > 0 && { intro: intro.join(" ") }),
    ...(stats && { stats }),
    ...(footer && { footer }),
  };
}

function cleanBulletLine(rawLine: string) {
  return rawLine
    .trim()
    .replace(/^[-*+]\s+/, "")
    .replace(/^\d+[.)]\s+/, "")
    .replace(/\s+https?:\/\/\S+/g, "")
    .replace(/\s+in\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractPlainReleaseNote(note: string): ExtractedReleaseNote {
  const introLines: string[] = [];
  const items: string[] = [];
  let totalItems = 0;
  let seenHeadingOrList = false;

  for (const rawLine of stripMarkup(note, true).split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const plain = trimmed.replace(/\*\*([^*]+)\*\*/g, "$1");
    if (isStopLine(normalizeLine(plain))) break;
    if (/^#{1,6}\s+/.test(plain)) {
      seenHeadingOrList = true;
      continue;
    }
    if (isIgnoredLine(plain)) continue;
    if (!seenHeadingOrList && !/^(?:[-*+]\s+|\d+[.)]\s+)/.test(trimmed)) {
      introLines.push(plain);
      continue;
    }
    seenHeadingOrList = true;
    const item = cleanBulletLine(trimmed);
    if (!item) continue;
    totalItems += 1;
    if (items.length < MAX_RELEASE_NOTE_ITEMS_PER_GROUP) items.push(truncateItem(item));
  }

  return {
    items,
    totalItems,
    ...(introLines.length > 0 && { intro: introLines.join(" ") }),
  };
}

function extractItems(note: string | null | undefined): ExtractedReleaseNote {
  if (!note) return { items: [], totalItems: 0 };
  const summaryEnd = note.search(/<details>\s*<summary>\s*Full changelog\s*<\/summary>/i);
  if (summaryEnd >= 0) return extractGeneratedSummary(note.slice(0, summaryEnd));
  return extractPlainReleaseNote(note);
}

type ElectronReleaseNoteEntry = { version: string; note: string | null | undefined };

function isReleaseNoteEntry(value: unknown): value is ElectronReleaseNoteEntry {
  return (
    isRecord(value) &&
    typeof value.version === "string" &&
    (typeof value.note === "string" || value.note === null || value.note === undefined)
  );
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// GitHub's releases.atom only holds the newest ~10 releases; when a stable release falls off
// page 1 behind nightlies, electron-updater attaches the newest feed entry's notes instead.
export function releaseNotesOfOfferedVersion(info: {
  version: string;
  releaseNotes?: unknown;
  releaseName?: string | null | undefined;
}): unknown {
  if (typeof info.releaseNotes !== "string" || !info.releaseName) return info.releaseNotes;
  const namesVersion = new RegExp(`(?:^|[^\\w.-])v?${escapeRegExp(info.version)}(?![\\w.-])`);
  return namesVersion.test(info.releaseName) ? info.releaseNotes : undefined;
}

function toRawEntries(releaseNotes: unknown, fallbackVersion: string): ElectronReleaseNoteEntry[] {
  if (typeof releaseNotes === "string") {
    return [{ version: fallbackVersion, note: releaseNotes }];
  }
  if (Array.isArray(releaseNotes)) {
    return releaseNotes.filter(isReleaseNoteEntry);
  }
  return [];
}

function resolveReleasedAt(version: string, offeredVersion: string, releaseDate?: string) {
  if (version === offeredVersion && releaseDate) return releaseDate;
  return releaseDateFromVersion(version);
}

export function normalizeDesktopUpdateReleaseNotes(
  releaseNotes: unknown,
  fallbackVersion: string,
  channel: UpdateChannel,
  releaseDate?: string,
): { releaseNotes: DesktopUpdateReleaseNote[]; omittedReleaseCount: number } {
  const raw = toRawEntries(releaseNotes, fallbackVersion).filter((entry) => {
    const entryChannel = releaseChannel(entry.version);
    return entryChannel === null || entryChannel === channel;
  });

  const normalized = raw.flatMap((entry) => {
    const extracted = extractItems(entry.note);
    if (extracted.totalItems === 0 && !extracted.intro && !extracted.stats) return [];
    const releasedAt = resolveReleasedAt(entry.version, fallbackVersion, releaseDate);
    return [
      {
        version: entry.version,
        ...extracted,
        ...(releasedAt && { releasedAt }),
      },
    ];
  });

  return {
    releaseNotes: normalized.slice(0, MAX_RELEASE_NOTE_GROUPS),
    omittedReleaseCount: Math.max(0, normalized.length - MAX_RELEASE_NOTE_GROUPS),
  };
}
