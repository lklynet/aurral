import {
  adjustLightnessForContrast,
  colorAtContrast,
  contrastRatio,
  hexToOklch,
  isDarkColor,
  mixColors,
  normalizeHexColor,
  oklchToHex,
  type HexColor,
  withAlpha,
} from "./themeColor.ts";
import { THEME_PRESETS } from "./themePresets.ts";
import {
  addWindowEventListener,
  cancelBrowserAnimationFrame,
  dispatchWindowEvent,
  getBrowserComputedStyle,
  getBrowserDocument,
  getBrowserStorage,
  matchMediaQuery,
  nowMs,
} from "./browserCapabilities.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { unknownList } from "../../../lib/unknownList.ts";
import { serverScoped } from "./server.ts";

export const THEME_STORAGE_KEY = "aurralTheme:v2";
export const THEME_PAINT_STORAGE_KEY = "aurralThemePaint:v1";
export const THEME_OWNER_STORAGE_KEY = "aurralThemeOwner:v1";
export const LEGACY_THEME_STORAGE_KEYS = [
  "aurralTheme",
  "aurralThemeAppearance:v1",
  "aurralThemes:v1",
];
export const THEME_DOCUMENT_VERSION = 2;
export const DEFAULT_THEME_ID = "aurral";
export const THEME_APPEARANCES: readonly unknown[] = ["system", "light", "dark"];
export const THEME_MODES = ["light", "dark"] as const;
export const MAX_CUSTOM_THEMES = 50;
export const THEME_SEED_ROLES = [
  "background",
  "text",
  "accent",
  "danger",
  "warning",
  "success",
  "info",
] as const;

export const THEME_COLOR_ROLES = [
  "chrome",
  "surface",
  "surfaceRaised",
  "surfacePopover",
  "surfaceHover",
  "surfaceSelected",
  "text",
  "textMuted",
  "textSubtle",
  "border",
  "borderStrong",
  "accent",
  "accentContrast",
  "danger",
  "warning",
  "success",
  "info",
  "ring",
  "controlOn",
  "controlOnContrast",
  "scrim",
] as const;

type ThemeMode = (typeof THEME_MODES)[number];
type ThemeSeedRole = (typeof THEME_SEED_ROLES)[number];
type ThemeColorRole = (typeof THEME_COLOR_ROLES)[number];
type ThemeSeed = Partial<Record<ThemeSeedRole, HexColor>> & {
  background: HexColor;
  accent: HexColor;
};
type StoredThemeSeed = Partial<Record<ThemeSeedRole, unknown>>;
type Theme = { id: string; name: string } & (
  | { light: ThemeSeed; dark?: ThemeSeed }
  | { light?: ThemeSeed; dark: ThemeSeed }
);
type StoredTheme = {
  id?: unknown;
  name?: unknown;
  light?: StoredThemeSeed | null;
  dark?: StoredThemeSeed | null;
};
type ThemeDocument = {
  version: number;
  themeId: string;
  appearance: string;
  matchArtwork: boolean;
  goldRecord: boolean;
  themes: Theme[];
};
type StoredThemeDocument = {
  version?: unknown;
  themeId?: unknown;
  appearance?: unknown;
  matchArtwork?: unknown;
  goldRecord?: unknown;
  themes?: unknown;
};

const cssVariable = (role: ThemeColorRole) =>
  `--aurral-${role.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;

const STATUS_DEFAULTS = {
  light: { danger: "#dc2626", warning: "#b45309", success: "#15803d", info: "#2563eb" },
  dark: { danger: "#ef4444", warning: "#f59e0b", success: "#22c55e", info: "#60a5fa" },
} satisfies Record<ThemeMode, Record<"danger" | "warning" | "success" | "info", HexColor>>;

export const AURRAL_THEME = {
  id: DEFAULT_THEME_ID,
  name: "Aurral",
  light: { background: "#ffffff", text: "#171717", accent: "#171717" },
  dark: { background: "#000000", text: "#ffffff", accent: "#ffffff" },
} satisfies Theme;

export const BUILT_IN_THEMES: [Theme, ...Theme[]] = [AURRAL_THEME, ...THEME_PRESETS];
const BUILT_IN_THEME_IDS = new Set<string>(BUILT_IN_THEMES.map((theme) => theme.id));

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const otherMode = (mode: ThemeMode): ThemeMode => (mode === "dark" ? "light" : "dark");

function readableOn(background: HexColor, candidates: HexColor[]) {
  return (
    ([...candidates, "#ffffff", "#000000"] satisfies HexColor[]).find(
      (color) => contrastRatio(color, background) >= 4.5,
    ) ||
    (contrastRatio("#ffffff", background) >= contrastRatio("#000000", background)
      ? "#ffffff"
      : "#000000")
  );
}

function buildThemeSurfaceLadder(surface: HexColor, dark: boolean) {
  const base = hexToOklch(surface);
  const shade = (delta: number, from = base.l) => oklchToHex({ ...base, l: from + delta });
  const ladder = dark ? Math.max(base.l, 0.11) : base.l;
  const toward = dark ? 1 : -1;
  const surfaceRaised = shade(toward * (dark ? 0.055 : 0.035), ladder);
  return {
    base,
    surfaceRaised,
    surfacePopover: dark ? surfaceRaised : shade(-0.075, ladder),
    surfaceHover: shade(toward * (dark ? 0.11 : 0.13), ladder),
    chrome: dark ? shade(0.005, ladder) : shade(-0.07),
    selectionBase: dark ? shade(0, ladder) : surface,
  };
}

function buildStatusColors(seed: ThemeSeed, surfacePopover: HexColor, dark: boolean) {
  const defaults = STATUS_DEFAULTS[dark ? "dark" : "light"];
  return {
    danger: adjustLightnessForContrast(seed.danger || defaults.danger, surfacePopover, 4.5),
    warning: adjustLightnessForContrast(seed.warning || defaults.warning, surfacePopover, 4.5),
    success: adjustLightnessForContrast(seed.success || defaults.success, surfacePopover, 4.5),
    info: adjustLightnessForContrast(seed.info || defaults.info, surfacePopover, 4.5),
  };
}

export function createThemePalette(seed: ThemeSeed) {
  const dark = isDarkColor(seed.background);
  const surface = normalizeHexColor(seed.background);
  const { base, surfaceRaised, surfacePopover, surfaceHover, chrome, selectionBase } =
    buildThemeSurfaceLadder(surface, dark);

  const textSeed =
    seed.text || oklchToHex({ l: dark ? 0.96 : 0.2, c: Math.min(base.c, 0.02), h: base.h });
  const text = adjustLightnessForContrast(textSeed, surfacePopover, 7);
  const textColor = hexToOklch(text);
  const textContrast = contrastRatio(text, surfacePopover);
  const mutedTarget = clamp(textContrast * 0.48, 4.6, textContrast);
  const subtleTarget = clamp(textContrast * 0.25, 3.2, mutedTarget);
  const textMuted = colorAtContrast(textColor.h, textColor.c, surfacePopover, mutedTarget, dark);
  const textSubtle = colorAtContrast(textColor.h, textColor.c, surfacePopover, subtleTarget, dark);

  const accent = adjustLightnessForContrast(seed.accent, surface, 3);
  const accentContrast = readableOn(accent, [text, surface]);

  return {
    chrome,
    surface,
    surfaceRaised,
    surfacePopover,
    surfaceHover,
    surfaceSelected: mixColors(selectionBase, accent, dark ? 0.19 : 0.1),
    text,
    textMuted,
    textSubtle,
    border: withAlpha(text, 0.08),
    borderStrong: withAlpha(text, dark ? 0.11 : 0.14),
    accent,
    accentContrast,
    ...buildStatusColors(seed, surfacePopover, dark),
    ring: withAlpha(text, 0.46),
    controlOn: accent,
    controlOnContrast: accentContrast,
    scrim: dark ? "#000000b8" : withAlpha(chrome, 0.72),
  };
}

type ThemePalette = ReturnType<typeof createThemePalette>;

function mirrorSeed(seed: ThemeSeed, mode: ThemeMode): ThemeSeed {
  const dark = mode === "dark";
  const background = hexToOklch(seed.background);
  const mirrored: ThemeSeed = {
    background: oklchToHex(
      dark
        ? { l: 0.2, c: Math.min(background.c, 0.03), h: background.h }
        : { l: 0.98, c: Math.min(background.c * 0.5, 0.012), h: background.h },
    ),
    accent: seed.accent,
  };
  if (seed.text) {
    const text = hexToOklch(seed.text);
    mirrored.text = oklchToHex({ l: dark ? 0.93 : 0.24, c: Math.min(text.c, 0.03), h: text.h });
  }
  for (const role of ["danger", "warning", "success", "info"] as const) {
    if (seed[role]) mirrored[role] = seed[role];
  }
  return mirrored;
}

export function getThemeSeed(theme: Theme, mode: ThemeMode): ThemeSeed {
  const direct = theme[mode];
  if (direct) return direct;
  const fallback = theme[otherMode(mode)];
  if (!fallback) return AURRAL_THEME[mode];
  return mirrorSeed(fallback, mode);
}

const paletteCache = new WeakMap<Theme, Partial<Record<ThemeMode, ThemePalette>>>();

export function getThemePalette(theme: Theme, mode: ThemeMode) {
  let palettes = paletteCache.get(theme);
  if (!palettes) {
    palettes = {};
    paletteCache.set(theme, palettes);
  }
  palettes[mode] ||= createThemePalette(getThemeSeed(theme, mode));
  return palettes[mode];
}

export function tintSeedWithArtwork(seed: ThemeSeed, artwork: HexColor): ThemeSeed {
  const art = hexToOklch(artwork);
  const background = hexToOklch(seed.background);
  const dark = isDarkColor(seed.background);
  return {
    ...seed,
    accent: artwork,
    background: oklchToHex({
      l: background.l,
      c: dark ? Math.min(0.022, art.c * 0.25) : Math.min(0.014, art.c * 0.15),
      h: art.h,
    }),
  };
}

function normalizeSeed(value: unknown, mode: ThemeMode, themeName: string): ThemeSeed {
  if (!isRecord(value)) {
    throw new Error(`${themeName} has unreadable ${mode} colors.`);
  }
  const seed: Partial<Record<ThemeSeedRole, HexColor>> = {};
  for (const role of THEME_SEED_ROLES) {
    if (value[role] === undefined || value[role] === null || value[role] === "") continue;
    const color = normalizeHexColor(value[role]);
    if (!color) throw new Error(`${themeName} has an invalid ${mode} ${role} color.`);
    seed[role] = color;
  }
  if (!seed.background || !seed.accent)
    throw new Error(`${themeName} needs a ${mode} background and accent color.`);
  if (isDarkColor(seed.background) !== (mode === "dark")) {
    throw new Error(`${themeName} needs a ${mode} background for its ${mode} colors.`);
  }
  return { ...seed, background: seed.background, accent: seed.accent };
}

export function normalizeThemeName(value: unknown) {
  const name = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
  if (!name) throw new Error("Give the theme a name.");
  if (name.length > 48) throw new Error("Theme names can be up to 48 characters.");
  return name;
}

export function isThemeId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9](?:[a-z0-9-]{0,63})$/.test(value);
}

export function normalizeTheme(value: unknown): Theme {
  if (!isRecord(value)) throw new Error("This theme is unreadable.");
  const name = normalizeThemeName(value.name);
  if (!isThemeId(value.id)) throw new Error(`${name} has an invalid id.`);
  const theme: { id: string; name: string; light?: ThemeSeed; dark?: ThemeSeed } = {
    id: value.id,
    name,
  };
  for (const mode of THEME_MODES) {
    if (value[mode] !== undefined && value[mode] !== null)
      theme[mode] = normalizeSeed(value[mode], mode, name);
  }
  if (theme.light) return { ...theme, light: theme.light };
  if (theme.dark) return { ...theme, dark: theme.dark };
  throw new Error(`${name} needs light or dark colors.`);
}

export function createThemeId(name: unknown, takenIds: string[] = []) {
  const slug =
    String(name || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "theme";
  const taken = new Set([...BUILT_IN_THEME_IDS, ...takenIds]);
  let id = `custom-${slug}`;
  for (let suffix = 2; taken.has(id); suffix += 1) id = `custom-${slug}-${suffix}`;
  return id;
}

export function createDefaultThemeDocument(): ThemeDocument {
  return {
    version: THEME_DOCUMENT_VERSION,
    themeId: DEFAULT_THEME_ID,
    appearance: "system",
    matchArtwork: true,
    goldRecord: true,
    themes: [],
  };
}

export function normalizeThemeDocument(value: unknown): ThemeDocument {
  const document = createDefaultThemeDocument();
  if (!isRecord(value) || value.version !== THEME_DOCUMENT_VERSION) return document;
  if (typeof value.appearance === "string" && THEME_APPEARANCES.includes(value.appearance))
    document.appearance = value.appearance;
  document.matchArtwork = value.matchArtwork === true;
  document.goldRecord = value.goldRecord !== false;
  const seen = new Set<string>(BUILT_IN_THEME_IDS);
  for (const item of unknownList(value.themes)) {
    if (document.themes.length >= MAX_CUSTOM_THEMES) break;
    try {
      const theme = normalizeTheme(item);
      if (seen.has(theme.id)) continue;
      seen.add(theme.id);
      document.themes.push(theme);
    } catch {
      continue;
    }
  }
  if (isThemeId(value.themeId) && seen.has(value.themeId)) document.themeId = value.themeId;
  return document;
}

export function isDefaultThemeDocument(document: ThemeDocument) {
  return JSON.stringify(document) === JSON.stringify(createDefaultThemeDocument());
}

function extractLegacySeed(colors: Record<string, unknown>) {
  const background = normalizeHexColor(String(colors.surface || "").slice(0, 7));
  const accent = normalizeHexColor(String(colors.accent || "").slice(0, 7));
  if (!background || !accent) return null;
  const seed: StoredThemeSeed = { background, accent };
  for (const role of ["text", "danger", "warning", "success", "info"] as const) {
    const color = normalizeHexColor(String(colors[role] || "").slice(0, 7));
    if (color) seed[role] = color;
  }
  const mode: ThemeMode = isDarkColor(background) ? "dark" : "light";
  return { mode, seed };
}

function convertLegacyTheme(value: unknown): StoredTheme {
  if (!isRecord(value) || !isRecord(value.colors))
    throw new Error("This theme file is unreadable.");
  const variants = isRecord(value.variants) ? Object.values(value.variants) : [];
  const palettes = [value.colors, ...variants].filter(isRecord);
  const theme: StoredTheme = { id: value.id, name: value.name ?? value.label };
  for (const colors of palettes) {
    const extracted = extractLegacySeed(colors);
    if (extracted && !theme[extracted.mode]) theme[extracted.mode] = extracted.seed;
  }
  return theme;
}

function readStorage(key: string): string | null {
  try {
    return getBrowserStorage("local")?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string | null) {
  try {
    const storage = getBrowserStorage("local");
    if (value === null) storage?.removeItem(key);
    else storage?.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function parseJson(value: string | null): unknown {
  try {
    return JSON.parse(String(value));
  } catch {
    return null;
  }
}

function resolveLegacyThemeId(legacy: StoredTheme, taken: string[]) {
  if (isThemeId(legacy.id) && !BUILT_IN_THEME_IDS.has(legacy.id) && !taken.includes(legacy.id)) {
    return legacy.id;
  }
  return createThemeId(legacy.name, taken);
}

function migrateLegacyThemes(legacyThemes: unknown, selection: string | null) {
  const themes: Theme[] = [];
  let themeId = THEME_APPEARANCES.includes(selection) ? DEFAULT_THEME_ID : selection;
  for (const item of unknownList(legacyThemes)) {
    try {
      const legacy = convertLegacyTheme(item);
      const id = resolveLegacyThemeId(
        legacy,
        themes.map((theme) => theme.id),
      );
      themes.push(normalizeTheme({ ...legacy, id }));
      if (legacy.id === selection) themeId = id;
    } catch {
      continue;
    }
  }
  return { themes, themeId };
}

function migrateLegacyDocument(): ThemeDocument | null {
  const selection = readStorage("aurralTheme");
  const appearance = readStorage("aurralThemeAppearance:v1");
  const legacyThemes = parseJson(readStorage("aurralThemes:v1"));
  if (selection === null && appearance === null && legacyThemes === null) return null;
  const { themes, themeId } = migrateLegacyThemes(legacyThemes, selection);
  const document = normalizeThemeDocument({
    version: THEME_DOCUMENT_VERSION,
    themeId,
    appearance: THEME_APPEARANCES.includes(selection) ? selection : appearance,
    themes,
  });
  const keptEveryTheme = document.themes.length === themes.length;
  if (writeStorage(THEME_STORAGE_KEY, JSON.stringify(document)) && keptEveryTheme) {
    for (const key of LEGACY_THEME_STORAGE_KEYS) writeStorage(key, null);
  }
  return document;
}

function readLocalDocument(): ThemeDocument {
  const stored = parseJson(readStorage(THEME_STORAGE_KEY));
  if (isRecord(stored)) return normalizeThemeDocument(stored);
  return migrateLegacyDocument() || createDefaultThemeDocument();
}

let documentCache: ThemeDocument | null = null;
let artworkColor: HexColor | null = null;
let preview: { theme: Theme; mode?: ThemeMode } | null = null;
let saveToAccount: ((document: ThemeDocument) => void) | null = null;
let appliedPalette: ThemePalette | null = null;
let tweenFrame: number | null = null;
let lastPaintCache: string | null = null;
const listeners = new Set<() => void>();

export function getThemeDocument(): ThemeDocument {
  documentCache ||= readLocalDocument();
  return documentCache;
}

export function subscribeToTheme(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function findTheme(themeId: string, document = getThemeDocument()) {
  return (
    BUILT_IN_THEMES.find((theme) => theme.id === themeId) ??
    document.themes.find((theme) => theme.id === themeId) ??
    null
  );
}

export function isCustomTheme(theme: Theme | null) {
  return theme !== null && !BUILT_IN_THEME_IDS.has(theme.id);
}

function commit(document: ThemeDocument, { fromAccount = false }: { fromAccount?: boolean } = {}) {
  documentCache = document;
  const storedLocally = writeStorage(THEME_STORAGE_KEY, JSON.stringify(document));
  render();
  for (const listener of listeners) listener();
  if (!fromAccount) saveToAccount?.(document);
  return storedLocally || Boolean(saveToAccount);
}

const NOT_SAVED_MESSAGE =
  "This browser couldn't save your themes. They'll reset when the page reloads.";

function update(changes: Partial<ThemeDocument>) {
  commit(normalizeThemeDocument({ ...getThemeDocument(), ...changes }));
}

export function selectTheme(themeId: string) {
  update({ themeId: findTheme(themeId) ? themeId : DEFAULT_THEME_ID });
}

export function setThemeAppearance(appearance: string) {
  update({ appearance: THEME_APPEARANCES.includes(appearance) ? appearance : "system" });
}

export function setImmersiveMode(enabled: unknown) {
  update({ matchArtwork: Boolean(enabled) });
}

export function setGoldRecord(goldRecord: boolean) {
  update({ goldRecord });
}

export function saveCustomTheme(value: StoredTheme, { select = true }: { select?: boolean } = {}) {
  const document = getThemeDocument();
  const existing = document.themes.find((theme) => theme.id === value.id);
  const exists = Boolean(existing);
  const id = existing
    ? existing.id
    : createThemeId(
        value.name,
        document.themes.map((theme) => theme.id),
      );
  const theme = normalizeTheme({ ...value, id });
  if (!exists && document.themes.length >= MAX_CUSTOM_THEMES) {
    throw new Error(`You can keep up to ${MAX_CUSTOM_THEMES} themes. Remove one to add another.`);
  }
  const themes = exists
    ? document.themes.map((item) => (item.id === id ? theme : item))
    : [...document.themes, theme];
  if (!commit({ ...document, themes, themeId: select ? id : document.themeId }))
    throw new Error(NOT_SAVED_MESSAGE);
  return theme;
}

export function removeCustomTheme(themeId: string) {
  const document = getThemeDocument();
  const index = document.themes.findIndex((theme) => theme.id === themeId);
  const theme = document.themes[index];
  if (!theme) return null;
  const removed = {
    theme,
    index,
    wasSelected: document.themeId === themeId,
  };
  commit({
    ...document,
    themes: document.themes.filter((theme) => theme.id !== themeId),
    themeId: removed.wasSelected ? DEFAULT_THEME_ID : document.themeId,
  });
  return removed;
}

export function restoreCustomTheme({
  theme,
  index,
  wasSelected,
}: NonNullable<ReturnType<typeof removeCustomTheme>>) {
  const document = getThemeDocument();
  if (document.themes.some((item) => item.id === theme.id)) return;
  if (document.themes.length >= MAX_CUSTOM_THEMES) {
    throw new Error(
      `You can keep up to ${MAX_CUSTOM_THEMES} themes. Remove one to restore ${theme.name}.`,
    );
  }
  const themes = [...document.themes];
  themes.splice(index, 0, theme);
  commit({ ...document, themes, themeId: wasSelected ? theme.id : document.themeId });
}

function syncThemeWithAccount(userId: number, accountDocument: StoredThemeDocument | null) {
  const owner = readStorage(THEME_OWNER_STORAGE_KEY);
  const account = serverScoped(String(userId));
  writeStorage(THEME_OWNER_STORAGE_KEY, account);
  if (accountDocument) {
    const next = normalizeThemeDocument(accountDocument);
    if (JSON.stringify(next) !== JSON.stringify(getThemeDocument()))
      commit(next, { fromAccount: true });
    return null;
  }
  if (owner && owner !== account) {
    commit(createDefaultThemeDocument(), { fromAccount: true });
    return null;
  }
  const local = getThemeDocument();
  return isDefaultThemeDocument(local) ? null : local;
}

export function startThemeAccountSync({
  userId,
  loadAccountTheme,
  saveAccountTheme,
  onSaveError,
}: {
  userId: number;
  loadAccountTheme: () => Promise<{ theme?: StoredThemeDocument | null } | undefined>;
  saveAccountTheme: (document: ThemeDocument) => Promise<unknown>;
  onSaveError?: () => void;
}) {
  let stopped = false;
  let edits = 0;
  let pending: Promise<unknown> = Promise.resolve();
  const save = (document: ThemeDocument) => {
    edits += 1;
    pending = pending
      .then(() => (stopped ? undefined : saveAccountTheme(document)))
      .catch(() => {
        if (!stopped) onSaveError?.();
      });
  };
  const refresh = () => {
    const editsAtStart = edits;
    return pending
      .then(() => loadAccountTheme())
      .then((response) => {
        if (stopped || edits !== editsAtStart) return;
        const upload = syncThemeWithAccount(userId, response?.theme || null);
        saveToAccount = save;
        if (upload) save(upload);
      })
      .catch(() => {});
  };
  const ready = refresh();
  return {
    ready,
    refresh,
    stop() {
      stopped = true;
      if (saveToAccount === save) saveToAccount = null;
    },
  };
}

export function previewTheme(theme: Theme | null, mode?: ThemeMode) {
  preview = theme ? { theme, mode } : null;
  render();
  for (const listener of listeners) listener();
}

export function setArtworkColor(color: unknown) {
  const next = normalizeHexColor(color);
  if (next === artworkColor) return;
  artworkColor = next;
  render({ animate: true });
}

function systemMode(): ThemeMode {
  return matchMediaQuery("(prefers-color-scheme: dark)")?.matches ? "dark" : "light";
}

export function resolveThemeMode(appearance = getThemeDocument().appearance): ThemeMode {
  return appearance === "light" || appearance === "dark" ? appearance : systemMode();
}

export function getPaintedThemeMode(): ThemeMode {
  return preview?.mode || resolveThemeMode();
}

function mixPaletteColor(from: string, to: string, amount: number): string {
  const fromHex = normalizeHexColor(from.slice(0, 7)) ?? "#000000";
  const toHex = normalizeHexColor(to.slice(0, 7)) ?? "#000000";
  const rgb = mixColors(fromHex, toHex, amount);
  if (from.length === 7 && to.length === 7) return rgb;
  const alpha = (hex: string) => (hex.length === 9 ? Number.parseInt(hex.slice(7), 16) / 255 : 1);
  return withAlpha(rgb, alpha(from) + (alpha(to) - alpha(from)) * amount);
}

function setVariables(root: HTMLElement, palette: ThemePalette | null) {
  for (const role of THEME_COLOR_ROLES) {
    if (palette) root.style.setProperty(cssVariable(role), palette[role]);
    else root.style.removeProperty(cssVariable(role));
  }
}

function updateMetaThemeColor(palette: ThemePalette | null) {
  const document = getBrowserDocument();
  if (!document) return;
  const narrow = matchMediaQuery("(max-width: 767px)")?.matches;
  const color =
    (narrow && palette?.surface) ||
    palette?.chrome ||
    getBrowserComputedStyle(document.body)?.backgroundColor;
  if (!color) return;
  const metas =
    typeof document.querySelectorAll === "function"
      ? document.querySelectorAll('meta[name="theme-color"]')
      : [];
  for (const meta of metas) meta.setAttribute("content", color);
}

function paint(
  root: HTMLElement,
  palette: ThemePalette | null,
  { animate, fallback }: { animate: boolean; fallback: ThemePalette },
) {
  if (tweenFrame !== null) {
    cancelBrowserAnimationFrame(tweenFrame);
    tweenFrame = null;
  }
  const from = appliedPalette || fallback;
  appliedPalette = palette;
  const reduceMotion = matchMediaQuery("(prefers-reduced-motion: reduce)")?.matches;
  const to = palette || fallback;
  const hasRaf = typeof globalThis.requestAnimationFrame === "function";
  if (!animate || reduceMotion || !hasRaf || from === to) {
    setVariables(root, palette);
    updateMetaThemeColor(palette);
    return;
  }
  const started = nowMs();
  const step = (now: number) => {
    const progress = Math.min(1, (now - started) / 280);
    const eased = 1 - (1 - progress) ** 3;
    if (progress < 1) {
      for (const role of THEME_COLOR_ROLES) {
        root.style.setProperty(cssVariable(role), mixPaletteColor(from[role], to[role], eased));
      }
      tweenFrame = globalThis.requestAnimationFrame(step);
      return;
    }
    tweenFrame = null;
    setVariables(root, palette);
    updateMetaThemeColor(palette);
  };
  tweenFrame = globalThis.requestAnimationFrame(step);
}

function writePaintCache(document: ThemeDocument, theme: Theme) {
  const cache = JSON.stringify({
    appearance: document.appearance,
    themeId: theme.id,
    light: theme.id === DEFAULT_THEME_ID ? null : getThemePalette(theme, "light"),
    dark: theme.id === DEFAULT_THEME_ID ? null : getThemePalette(theme, "dark"),
  });
  if (cache === lastPaintCache) return;
  lastPaintCache = cache;
  writeStorage(THEME_PAINT_STORAGE_KEY, cache);
}

function resolvePaintedPalette(theme: Theme, mode: ThemeMode, artwork: HexColor | null) {
  if (artwork) return createThemePalette(tintSeedWithArtwork(getThemeSeed(theme, mode), artwork));
  if (theme.id === DEFAULT_THEME_ID) return null;
  return getThemePalette(theme, mode);
}

function render({ animate = false }: { animate?: boolean } = {}) {
  const root = getBrowserDocument()?.documentElement;
  if (!root?.style) return;
  const document = getThemeDocument();
  const theme = preview?.theme || findTheme(document.themeId, document) || AURRAL_THEME;
  const mode = getPaintedThemeMode();
  const artwork = !preview && document.matchArtwork ? artworkColor : null;
  const palette = resolvePaintedPalette(theme, mode, artwork);
  root.dataset.theme = mode;
  root.dataset.themeId = theme.id;
  root.style.colorScheme = mode;
  paint(root, palette, { animate, fallback: getThemePalette(theme, mode) });
  if (!preview) writePaintCache(document, theme);
  dispatchWindowEvent(new Event("aurral:theme-changed"));
}

let initialized = false;

export function initializeTheme() {
  if (initialized) return;
  initialized = true;
  render();
  const darkQuery = matchMediaQuery("(prefers-color-scheme: dark)");
  if (darkQuery && typeof darkQuery.addEventListener === "function") {
    darkQuery.addEventListener("change", () => {
      if (getThemeDocument().appearance === "system") render();
      for (const listener of listeners) listener();
    });
  }
  const narrowQuery = matchMediaQuery("(max-width: 767px)");
  if (narrowQuery && typeof narrowQuery.addEventListener === "function") {
    narrowQuery.addEventListener("change", () => updateMetaThemeColor(appliedPalette));
  }
  addWindowEventListener("storage", (event) => {
    if (event.key !== THEME_STORAGE_KEY) return;
    documentCache = null;
    render();
    for (const listener of listeners) listener();
  });
}
