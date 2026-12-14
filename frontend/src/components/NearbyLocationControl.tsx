import { useState, useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ChevronDown, Locate, MapPin } from "./icons";

import type { useNearbyShows } from "../hooks/useNearbyShows";

type NearbyLocationControlProps = ReturnType<typeof useNearbyShows>["control"];

function getNearbyCityLabel(location: NearbyLocationControlProps["location"]) {
  if (!location) return "Location";
  if (location.city) return location.city;
  const first = location.label?.split(",")[0]?.trim();
  if (first) return first;
  if (location.postalCode) return location.postalCode;
  return "Location";
}

function isZipDraftValid(zip: string, country: string) {
  if (!zip.trim()) return false;
  const trimmedCountry = country.trim();
  return !trimmedCountry || /^[A-Za-z]{2}$/.test(trimmedCountry);
}

function NearbyZipForm({
  location,
  onChange,
  onCancel,
}: Pick<NearbyLocationControlProps, "location" | "onChange"> & { onCancel: () => void }) {
  const initial = location?.source === "zip" ? location : null;
  const [zipDraft, onZipChange] = useState(initial?.postalCode ?? "");
  const [countryDraft, onCountryChange] = useState(initial?.countryCode ?? "");
  const zipInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    zipInputRef.current?.focus();
  }, []);
  const onSave = () => {
    if (!isZipDraftValid(zipDraft, countryDraft)) return;
    onChange({ mode: "zip", zip: zipDraft.trim(), country: countryDraft.trim().toUpperCase() });
    onCancel();
  };
  const handleEnter = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    onSave();
  };
  return (
    <div className="artist-nearby-zip-editor artist-nearby-zip-editor--menu">
      <div className="artist-nearby-zip-editor__field">
        <label htmlFor="nearby-location-zip">ZIP or postal code</label>
        <input
          ref={zipInputRef}
          id="nearby-location-zip"
          type="text"
          value={zipDraft}
          onChange={(event) => onZipChange(event.target.value)}
          onKeyDown={handleEnter}
          className="artist-nearby-zip-editor__input"
          placeholder="ZIP or postal code"
        />
      </div>
      <div className="artist-nearby-zip-editor__field">
        <label htmlFor="nearby-location-country">Country code (optional)</label>
        <input
          id="nearby-location-country"
          type="text"
          value={countryDraft}
          onChange={(event) => onCountryChange(event.target.value)}
          onKeyDown={handleEnter}
          className="artist-nearby-zip-editor__input"
          placeholder="e.g. FR"
          maxLength={2}
          autoCapitalize="characters"
          autoComplete="country"
        />
      </div>
      <div className="artist-nearby-zip-editor__actions">
        <button type="button" onClick={onCancel} className="btn btn-secondary btn-sm">
          Cancel
        </button>
        <button
          type="button"
          onClick={onSave}
          className="btn btn-primary btn-sm"
          disabled={!isZipDraftValid(zipDraft, countryDraft)}
        >
          Save
        </button>
      </div>
    </div>
  );
}

function NearbyLocationControl({ location, disabled, onChange }: NearbyLocationControlProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [showZipForm, setShowZipForm] = useState(false);
  const cityLabel = getNearbyCityLabel(location);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const close = (event: Event & Partial<Pick<KeyboardEvent, "key">>) => {
      if (event.type === "keydown" && event.key !== "Escape") return;
      if (
        event.type === "mousedown" &&
        event.target instanceof Node &&
        wrapRef.current?.contains(event.target)
      ) {
        return;
      }
      setMenuOpen(false);
      setShowZipForm(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [menuOpen]);

  const closeMenu = () => {
    setMenuOpen(false);
    setShowZipForm(false);
  };

  const trigger = {
    type: "button",
    disabled,
    "aria-haspopup": "menu",
    "aria-expanded": menuOpen,
    onClick: () => (menuOpen ? closeMenu() : setMenuOpen(true)),
  } as const;
  return (
    <div ref={wrapRef} className="artist-nearby-location">
      {location ? (
        <button
          {...trigger}
          className={`artist-nearby-badge${menuOpen ? " is-open" : ""}`}
          aria-label={`Location: ${cityLabel}`}
        >
          <span>{cityLabel}</span>
          <ChevronDown
            className={`artist-icon-xs artist-nearby-badge__chevron${menuOpen ? " artist-chevron--open" : ""}`}
            aria-hidden="true"
          />
        </button>
      ) : (
        <button {...trigger} className="btn btn-primary btn-sm">
          <MapPin className="artist-icon-sm" aria-hidden="true" />
          Choose location
        </button>
      )}
      {menuOpen && (
        <div
          className="artist-dropdown artist-dropdown--right artist-nearby-location__menu"
          role="menu"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onChange({ mode: "ip" });
              closeMenu();
            }}
            className={`artist-menu-item${location?.source === "ip" ? " is-active" : ""}`}
          >
            <span className="artist-menu-item__label">
              <Locate className="artist-icon-sm" aria-hidden="true" />
              Your location
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => setShowZipForm(true)}
            className={`artist-menu-item${location?.source === "zip" ? " is-active" : ""}`}
          >
            Enter a location
          </button>
          {location && (
            <button
              type="button"
              role="menuitem"
              className="artist-menu-item"
              onClick={() => {
                onChange({ mode: "none" });
                closeMenu();
              }}
            >
              Clear location
            </button>
          )}
          {showZipForm && (
            <NearbyZipForm location={location} onChange={onChange} onCancel={closeMenu} />
          )}
        </div>
      )}
    </div>
  );
}

export default NearbyLocationControl;
