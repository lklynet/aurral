import { isDarkColor, normalizeHexColor } from "./themeColor.ts";
import {
  convertLegacyTheme,
  normalizeTheme,
  THEME_DOCUMENT_VERSION,
  THEME_MODES,
} from "./theme.ts";
import { isRecord } from "../../../lib/isRecord.ts";

export const THEME_GALLERY_URL = "https://tinted-theming.github.io/tinted-gallery/";
export const MAX_THEME_FILE_BYTES = 64 * 1024;

function readYamlScalar(raw: string) {
  const quoted = raw.match(/^(["'])(.*?)\1/);
  if (quoted) return quoted[2] ?? "";
  return raw.replace(/\s+#.*$/, "").trim();
}

const BASE16_STATUS_KEYS = [
  ["danger", "base08"],
  ["warning", "base0A"],
  ["success", "base0B"],
  ["info", "base0C"],
] as const;

function parseYamlKeyValues(text: string) {
  const values: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const [, key, value = ""] = line.match(/^\s*([A-Za-z0-9_-]+)\s*:\s*(.*?)\s*$/) ?? [];
    if (key) values[key] = readYamlScalar(value);
  }
  return values;
}

function parseBase16Scheme(text: string) {
  const values = parseYamlKeyValues(text);
  const color = (key: string) =>
    normalizeHexColor(
      values[key] || values[key.replace(/[A-F]$/, (letter) => letter.toLowerCase())],
    );
  const background = color("base00");
  const text0 = color("base05");
  const accent = color("base0D");
  if (!background || !text0 || !accent) {
    throw new Error("Paste an Aurral theme file or a base16 or base24 scheme.");
  }
  const mode = isDarkColor(background) ? "dark" : "light";
  const seed: Record<string, string> = { background, text: text0, accent };
  for (const [role, key] of BASE16_STATUS_KEYS) {
    const value = color(key);
    if (value) seed[role] = value;
  }
  return { name: (values.name || values.scheme || "Imported theme").slice(0, 48), [mode]: seed };
}

function parseThemeFile(value: Record<string, unknown>) {
  if (value.version === THEME_DOCUMENT_VERSION) {
    const theme: Record<string, unknown> = { name: value.name };
    for (const mode of THEME_MODES) if (value[mode]) theme[mode] = value[mode];
    return theme;
  }
  if (value.version === 1) {
    const { name, light, dark } = convertLegacyTheme(value);
    return { name, ...(light && { light }), ...(dark && { dark }) };
  }
  throw new Error("This theme file uses a version Aurral can't read.");
}

export function parseThemeText(text: string) {
  const source = String(text || "").trim();
  if (!source) throw new Error("Paste a theme or choose a file.");
  if (new TextEncoder().encode(source).byteLength > MAX_THEME_FILE_BYTES) {
    throw new Error("That file is too large to be a theme.");
  }
  if (source.startsWith("{")) {
    let value: unknown;
    try {
      value = JSON.parse(source);
    } catch {
      throw new Error("That theme file isn't valid JSON.");
    }
    if (!isRecord(value)) throw new Error("That theme file isn't valid JSON.");
    const { id: _id, ...theme } = normalizeTheme({ ...parseThemeFile(value), id: "import" });
    return theme;
  }
  return parseBase16Scheme(source);
}

export function serializeThemeFile(theme: { name: string; light?: unknown; dark?: unknown }) {
  return `${JSON.stringify(
    {
      version: THEME_DOCUMENT_VERSION,
      name: theme.name,
      ...(!!theme.light && { light: theme.light }),
      ...(!!theme.dark && { dark: theme.dark }),
    },
    null,
    2,
  )}\n`;
}
