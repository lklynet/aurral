import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { Check, Pencil, Plus, Trash2 } from "../../../components/icons";
import TooltipButton from "../../../components/TooltipButton.tsx";
import { ModalShell } from "../../../components/PlaylistModals.tsx";
import { useToast } from "../../../contexts/ToastContext";
import { asApiError } from "../../../utils/api/core.ts";
import { normalizeHexColor, type HexColor } from "../../../utils/themeColor.ts";
import {
  BUILT_IN_THEMES,
  getThemePalette,
  getThemeSeed,
  isCustomTheme,
  normalizeTheme,
  previewTheme,
  removeCustomTheme,
  resolveThemeMode,
  restoreCustomTheme,
  saveCustomTheme,
  selectTheme,
  THEME_MODES,
} from "../../../utils/theme.ts";
import "./themeSettings.css";

type Theme = (typeof BUILT_IN_THEMES)[number];
type ThemeMode = (typeof THEME_MODES)[number];
type ThemeSeed = ReturnType<typeof getThemeSeed>;
type ThemePalette = ReturnType<typeof getThemePalette>;
type RemovedTheme = NonNullable<ReturnType<typeof removeCustomTheme>>;
type ThemeDraft = { id?: string; name: string; light?: ThemeSeed; dark?: ThemeSeed };

const MODE_LABELS = { light: "Light", dark: "Dark" };

const SEED_FIELDS = [
  { role: "background", label: "Background" },
  { role: "text", label: "Text" },
  { role: "accent", label: "Accent" },
] as const;

function ThemeSwatch({ palette }: { palette: ThemePalette }) {
  return (
    <span className="theme-settings__swatch" aria-hidden="true">
      {[palette.surface, palette.textMuted, palette.accent].map((background, index) => (
        <span key={index} style={{ background }} />
      ))}
    </span>
  );
}

function ColorField({
  fieldKey,
  label,
  value,
  placeholder,
  onChange,
  onInvalidChange,
}: {
  fieldKey: string;
  label: string;
  value: HexColor | undefined;
  placeholder: string;
  onChange: (color: HexColor | null) => void;
  onInvalidChange: (fieldKey: string, invalid: boolean) => void;
}) {
  const id = useId();
  const [text, setText] = useState(value || "");
  const [prevValue, setPrevValue] = useState(value);
  if (prevValue !== value) {
    setPrevValue(value);
    if (normalizeHexColor(text) !== value) setText(value || "");
  }
  const invalid = text.trim() !== "" && !normalizeHexColor(text);
  useEffect(() => {
    onInvalidChange(fieldKey, invalid);
    return () => onInvalidChange(fieldKey, false);
  }, [fieldKey, invalid, onInvalidChange]);
  return (
    <div className="theme-settings__color-field">
      <label className="theme-settings__color-label" htmlFor={id}>
        {label}
      </label>
      <div className="theme-settings__color-inputs">
        <input
          type="color"
          className="theme-settings__color-swatch"
          value={value || placeholder}
          aria-label={`${label} color picker`}
          onChange={(event) => {
            const color = normalizeHexColor(event.target.value);
            if (color) onChange(color);
          }}
        />
        <input
          id={id}
          type="text"
          className="input theme-settings__color-text"
          value={text}
          placeholder={placeholder}
          spellCheck={false}
          autoComplete="off"
          aria-invalid={invalid}
          onChange={(event) => {
            setText(event.target.value);
            const color = normalizeHexColor(event.target.value);
            if (color) onChange(color);
            else if (!event.target.value.trim()) onChange(null);
          }}
        />
      </div>
    </div>
  );
}

function ThemeEditor({
  draft,
  onClose,
  onSaved,
  onRemoved,
  showError,
}: {
  draft: ThemeDraft;
  onClose: () => void;
  onSaved: (theme: Theme) => void;
  onRemoved: (removed: RemovedTheme) => void;
  showError: (message: string) => void;
}) {
  const [name, setName] = useState(draft.name);
  const [seeds, setSeeds] = useState({ light: draft.light || null, dark: draft.dark || null });
  const [mode, setMode] = useState(() => {
    const current = resolveThemeMode();
    if (seeds[current]) return current;
    return seeds.dark ? "dark" : "light";
  });
  const [error, setError] = useState("");
  const [invalidFields, setInvalidFields] = useState(() => new Set<string>());
  const nameId = useId();

  const setFieldInvalid = useCallback((fieldKey: string, invalid: boolean) => {
    setInvalidFields((current) => {
      if (current.has(fieldKey) === invalid) return current;
      const next = new Set(current);
      if (invalid) next.add(fieldKey);
      else next.delete(fieldKey);
      return next;
    });
  }, []);

  const validation = useMemo(() => {
    if (invalidFields.size) return { error: "Enter colors as hex values, like #1b1d2a." };
    try {
      return {
        theme: normalizeTheme({ id: draft.id || "draft", name: name || "Untitled", ...seeds }),
      };
    } catch (validationError) {
      return { error: asApiError(validationError)?.message };
    }
  }, [draft.id, invalidFields, name, seeds]);

  useEffect(() => {
    if (validation.theme) previewTheme(validation.theme, mode);
  }, [mode, validation]);

  useEffect(() => () => previewTheme(null), []);

  const other = mode === "dark" ? "light" : "dark";
  const seed = seeds[mode];
  const generatedSeed = validation.theme ? getThemeSeed(validation.theme, mode) : null;

  const updateSeed = (role: (typeof SEED_FIELDS)[number]["role"], color: HexColor | null) => {
    setError("");
    setSeeds((current) => {
      const next = { ...current[mode] };
      if (color) next[role] = color;
      else delete next[role];
      return { ...current, [mode]: next };
    });
  };

  const handleSave = () => {
    try {
      const saved = saveCustomTheme({ id: draft.id, name, ...seeds });
      onSaved(saved);
    } catch (saveError) {
      setError(asApiError(saveError)?.message ?? "");
    }
  };

  const handleRemove = () => {
    if (!draft.id) return;
    const removed = removeCustomTheme(draft.id);
    if (removed) onRemoved(removed);
    else showError("That theme was already removed.");
  };

  return (
    <ModalShell
      open
      title={draft.id ? "Edit theme" : "Create theme"}
      onClose={onClose}
      className="theme-settings__dialog"
      footer={
        <>
          {draft.id ? (
            <button
              type="button"
              className="btn btn-ghost-danger theme-settings__footer-start"
              onClick={handleRemove}
            >
              <Trash2 aria-hidden="true" /> Remove theme
            </button>
          ) : null}
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={handleSave}
            disabled={Boolean(validation.error)}
          >
            Save theme
          </button>
        </>
      }
    >
      <div className="theme-settings__editor">
        <div>
          <label className="artist-field-label" htmlFor={nameId}>
            Name
          </label>
          <input
            id={nameId}
            type="text"
            className="input"
            value={name}
            maxLength={48}
            onChange={(event) => {
              setName(event.target.value);
              setError("");
            }}
          />
        </div>
        <div className="theme-settings__tabs" role="group" aria-label="Colors to edit">
          {THEME_MODES.slice()
            .reverse()
            .map((tabMode) => (
              <button
                key={tabMode}
                type="button"
                aria-pressed={mode === tabMode}
                className={`theme-settings__tab${mode === tabMode ? " is-active" : ""}`}
                onClick={() => setMode(tabMode)}
              >
                {MODE_LABELS[tabMode]}
              </button>
            ))}
        </div>
        <div className="theme-settings__tab-panel">
          {seed ? (
            <>
              <div className="theme-settings__color-grid">
                {SEED_FIELDS.map(({ role, label }) => {
                  let placeholder = "#000000";
                  if (role === "text") placeholder = mode === "dark" ? "#f5f5f5" : "#171717";
                  return (
                    <ColorField
                      key={`${mode}-${role}`}
                      fieldKey={`${mode}-${role}`}
                      label={label}
                      value={seed[role]}
                      placeholder={placeholder}
                      onChange={(color) => updateSeed(role, color)}
                      onInvalidChange={setFieldInvalid}
                    />
                  );
                })}
              </div>
              {seeds[other] ? (
                <button
                  type="button"
                  className="btn btn-ghost theme-settings__inline-action"
                  onClick={() => setSeeds((current) => ({ ...current, [mode]: null }))}
                >
                  Generate {mode} colors from {other}
                </button>
              ) : null}
            </>
          ) : (
            <div className="theme-settings__generated">
              <p className="settings-page__hint">
                {MODE_LABELS[mode]} colors are generated from your {other} colors.
              </p>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={!generatedSeed}
                onClick={() => setSeeds((current) => ({ ...current, [mode]: generatedSeed }))}
              >
                Customize {mode} colors
              </button>
            </div>
          )}
          <p className="settings-page__hint">Text and accent colors adjust for readability.</p>
        </div>
        {error || validation.error ? (
          <p className="artist-error-text" role="alert">
            {error || validation.error}
          </p>
        ) : null}
      </div>
    </ModalShell>
  );
}

export function ThemePicker({
  selected,
  mode,
  themes,
}: {
  selected: Theme;
  mode: ThemeMode;
  themes: Theme[];
}) {
  const [draft, setDraft] = useState<ThemeDraft | null>(null);
  const { addToast, showSuccess, showError } = useToast();

  const openCreate = () => {
    let draftName = `My ${selected.name}`;
    if (isCustomTheme(selected)) {
      draftName = `${selected.name} copy`;
    } else if (selected.id === "aurral") {
      draftName = "My theme";
    }
    setDraft({ name: draftName, light: selected.light, dark: selected.dark });
  };

  const handleRemoved = (removed: RemovedTheme) => {
    setDraft(null);
    addToast(
      {
        message: `${removed.theme.name} removed`,
        action: {
          label: "Undo",
          onClick: () => {
            try {
              restoreCustomTheme(removed);
            } catch (restoreError) {
              showError(
                asApiError(restoreError)?.message ||
                  `Could not restore ${removed.theme.name}. Try again.`,
              );
            }
          },
        },
        duration: 8000,
      },
      "success",
    );
  };

  return (
    <>
      <div className="theme-settings__choices" role="group" aria-label="Theme">
        {BUILT_IN_THEMES.map((theme) => {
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
        <button
          type="button"
          className="theme-settings__choice theme-settings__create"
          aria-label="Create custom theme"
          aria-haspopup="dialog"
          onClick={openCreate}
        >
          <span aria-hidden="true" className="theme-settings__disc">
            <Plus />
          </span>
          <span>Custom</span>
        </button>
      </div>
      {themes.map((theme) => (
        <div className="theme-settings__custom" key={theme.id}>
          <button
            type="button"
            aria-pressed={selected.id === theme.id}
            className="theme-settings__select"
            onClick={() => selectTheme(theme.id)}
          >
            <ThemeSwatch palette={getThemePalette(theme, mode)} />
            <span>{theme.name}</span>
            {selected.id === theme.id ? <Check aria-hidden="true" /> : null}
          </button>
          <TooltipButton
            className="btn btn-icon btn-ghost"
            label={`Edit ${theme.name}`}
            onClick={() => setDraft(theme)}
          >
            <Pencil aria-hidden="true" />
          </TooltipButton>
        </div>
      ))}
      {draft ? (
        <ThemeEditor
          draft={draft}
          showError={showError}
          onClose={() => setDraft(null)}
          onSaved={(theme) => {
            setDraft(null);
            showSuccess(`${theme.name} saved`);
          }}
          onRemoved={handleRemoved}
        />
      ) : null}
    </>
  );
}
