import { useSyncExternalStore } from "react";
import { Check, ChevronRight, Monitor, Moon, Sun } from "../../../components/icons";
import PillToggle from "../../../components/PillToggle";
import { SettingsLink } from "../../../navigation/settingsRoute";
import { useThemeDocument } from "../../../hooks/useThemeDocument.ts";
import {
  AURRAL_THEME,
  findTheme,
  getAllThemes,
  getThemePalette,
  resolveThemeMode,
  selectTheme,
  setImmersiveMode,
  setThemeAppearance,
  subscribeToTheme,
} from "../../../utils/theme.ts";
import { ThemePicker } from "../components/ThemeSettings";
import { SettingsGroup, SettingsPage, SettingsRow, useSettingsItem } from "../SettingsLayout";

const APPEARANCE_OPTIONS = [
  { id: "system", label: "System", Icon: Monitor },
  { id: "light", label: "Light", Icon: Sun },
  { id: "dark", label: "Dark", Icon: Moon },
] as const;

export function AppearanceSection() {
  const themeDocument = useThemeDocument();
  const mode = useSyncExternalStore(subscribeToTheme, resolveThemeMode);
  const selected = findTheme(themeDocument.themeId, themeDocument) ?? AURRAL_THEME;
  const item = useSettingsItem();

  if (item === "themes")
    return <ThemePicker themes={themeDocument.themes} selected={selected} mode={mode} />;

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
      <SettingsGroup
        title="Theme"
        actions={
          <SettingsLink to="appearance/themes" className="btn btn-ghost btn-sm">
            Manage <ChevronRight aria-hidden="true" />
          </SettingsLink>
        }
      >
        <div className="theme-settings__choices" role="group" aria-label="Theme">
          {getAllThemes(themeDocument).map((theme) => {
            const { surface, text, accent } = getThemePalette(theme, mode);
            const active = theme.id === selected.id;
            return (
              <button
                key={theme.id}
                type="button"
                className="theme-settings__choice"
                aria-pressed={active}
                onClick={() => selectTheme(theme.id)}
              >
                <span
                  aria-hidden="true"
                  className="theme-settings__disc"
                  style={{
                    background: `linear-gradient(135deg, ${surface} 50%, ${text} 50% 70%, ${accent} 70%)`,
                  }}
                >
                  {active ? <Check /> : null}
                </span>
                <span>{theme.name}</span>
              </button>
            );
          })}
        </div>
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
