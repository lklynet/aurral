import { useSyncExternalStore } from "react";
import { Monitor, Moon, Sun } from "../../../components/icons";
import PillToggle from "../../../components/PillToggle";
import { useThemeDocument } from "../../../hooks/useThemeDocument.ts";
import {
  AURRAL_THEME,
  findTheme,
  resolveThemeMode,
  setImmersiveMode,
  setThemeAppearance,
  subscribeToTheme,
} from "../../../utils/theme.ts";
import { ThemePicker } from "../components/ThemeSettings";
import { SettingsGroup, SettingsPage, SettingsRow } from "../SettingsLayout";

const APPEARANCE_OPTIONS = [
  { id: "system", label: "System", Icon: Monitor },
  { id: "light", label: "Light", Icon: Sun },
  { id: "dark", label: "Dark", Icon: Moon },
] as const;

export function AppearanceSection() {
  const themeDocument = useThemeDocument();
  const mode = useSyncExternalStore(subscribeToTheme, resolveThemeMode);
  const selected = findTheme(themeDocument.themeId, themeDocument) ?? AURRAL_THEME;

  return (
    <SettingsPage title="Appearance">
      <SettingsGroup title="Color scheme">
        <div className="theme-settings__scheme" role="group" aria-label="Color scheme">
          {APPEARANCE_OPTIONS.map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              className={`artist-segmented-button${themeDocument.appearance === id ? " is-active" : ""}`}
              aria-pressed={themeDocument.appearance === id}
              onClick={() => setThemeAppearance(id)}
            >
              <Icon aria-hidden="true" />
              {label}
            </button>
          ))}
        </div>
      </SettingsGroup>
      <SettingsGroup title="Theme">
        <ThemePicker themes={themeDocument.themes} selected={selected} mode={mode} />
        <SettingsRow
          label="Immersive mode"
          htmlFor="theme-immersive-mode"
          help="Tint the app and player with album colors."
        >
          <PillToggle
            id="theme-immersive-mode"
            checked={themeDocument.matchArtwork}
            aria-label="Immersive mode"
            onChange={(event) => setImmersiveMode(event.target.checked)}
          />
        </SettingsRow>
      </SettingsGroup>
    </SettingsPage>
  );
}
