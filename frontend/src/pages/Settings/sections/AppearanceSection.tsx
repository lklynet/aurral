import { useSyncExternalStore } from "react";
import { Monitor, Moon, Sun } from "../../../components/icons";
import PillToggle from "../../../components/PillToggle";
import { SidebarLogo } from "../../../components/SidebarLogo";
import TooltipButton from "../../../components/TooltipButton";
import { useAuth } from "../../../contexts/AuthContext";
import { useSupporter } from "../../../hooks/useSupporter";
import { useThemeDocument } from "../../../hooks/useThemeDocument.ts";
import {
  AURRAL_THEME,
  findTheme,
  resolveThemeMode,
  setGoldRecord,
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

const LOGO_OPTIONS = [
  { gold: true, label: "Gold record" },
  { gold: false, label: "Aurral logo" },
];

export function AppearanceSection() {
  const { hasFeature } = useAuth();
  const supportsLogo = hasFeature("supporterLogo");
  const { data: status } = useSupporter(supportsLogo);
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
        {supportsLogo && status?.supporter && (
          <SettingsRow label="Sidebar logo">
            <div className="theme-settings__logo" role="group" aria-label="Sidebar logo">
              {LOGO_OPTIONS.map(({ gold, label }) => {
                const active = themeDocument.goldRecord === gold;
                return (
                  <TooltipButton
                    key={label}
                    label={label}
                    className={`artist-segmented-button${active ? " is-active" : ""}`}
                    aria-pressed={active}
                    onClick={() => {
                      if (!active) setGoldRecord(gold);
                    }}
                  >
                    <SidebarLogo gold={gold} />
                  </TooltipButton>
                );
              })}
            </div>
          </SettingsRow>
        )}
      </SettingsGroup>
    </SettingsPage>
  );
}
