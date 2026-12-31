import { useId, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, Locate, MapPin, X } from "./icons";
import { groupMenuItems, LibraryItemMenu } from "./LibraryItemMenu";
import { ModalShell } from "./PlaylistModals";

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

function NearbyLocationDialog({
  location,
  onChange,
  onClose,
}: Pick<NearbyLocationControlProps, "location" | "onChange"> & { onClose: () => void }) {
  const initial = location?.source === "zip" ? location : null;
  const [zip, setZip] = useState(initial?.postalCode ?? "");
  const [country, setCountry] = useState(initial?.countryCode ?? "");
  const zipRef = useRef<HTMLInputElement>(null);
  const id = useId();
  const valid = isZipDraftValid(zip, country);
  const save = () => {
    if (!valid) return;
    onChange({ mode: "zip", zip: zip.trim(), country: country.trim().toUpperCase() });
    onClose();
  };
  const saveOnEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && !event.nativeEvent.isComposing) save();
  };
  return (
    <ModalShell
      open
      title="Enter a location"
      className="playlist-modal--create"
      initialFocusRef={zipRef}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={!valid} onClick={save}>
            Save
          </button>
        </>
      }
    >
      <div className="playlist-modal__fields">
        <div>
          <label className="playlist-field__label" htmlFor={id}>
            ZIP or postal code
          </label>
          <input
            ref={zipRef}
            id={id}
            className="input input--tall"
            value={zip}
            onChange={(event) => setZip(event.target.value)}
            onKeyDown={saveOnEnter}
          />
        </div>
        <div>
          <label className="playlist-field__label" htmlFor={`${id}-country`}>
            Country code <span className="playlist-field__optional">(optional)</span>
          </label>
          <input
            id={`${id}-country`}
            className="input input--tall"
            value={country}
            onChange={(event) => setCountry(event.target.value)}
            onKeyDown={saveOnEnter}
            placeholder="e.g. FR"
            maxLength={2}
            autoCapitalize="characters"
            autoComplete="country"
          />
        </div>
      </div>
    </ModalShell>
  );
}

function NearbyLocationControl({ location, disabled, onChange }: NearbyLocationControlProps) {
  const [editing, setEditing] = useState(false);
  const cityLabel = getNearbyCityLabel(location);

  return (
    <>
      <LibraryItemMenu
        label="Location"
        triggerLabel={location ? `Location: ${cityLabel}` : "Choose location"}
        triggerClassName={location ? "artist-nearby-badge" : "btn btn-primary btn-sm"}
        triggerIcon={
          location ? (
            <>
              {cityLabel}
              <ChevronDown className="artist-icon-xs" aria-hidden="true" />
            </>
          ) : (
            <>
              <MapPin className="artist-icon-sm" aria-hidden="true" />
              Choose location
            </>
          )
        }
        contextMenu={false}
        disabled={disabled}
        items={groupMenuItems(
          [
            {
              id: "ip",
              label: "Your location",
              icon: Locate,
              radio: true,
              selected: location?.source === "ip",
              onSelect: () => onChange({ mode: "ip" }),
            },
            {
              id: "zip",
              label: "Enter a location",
              icon: MapPin,
              radio: true,
              selected: location?.source === "zip",
              closeBeforeSelect: true,
              onSelect: () => setEditing(true),
            },
          ],
          [
            location && {
              id: "clear",
              label: "Clear location",
              icon: X,
              onSelect: () => onChange({ mode: "none" }),
            },
          ],
        )}
      />
      {editing ? (
        <NearbyLocationDialog
          location={location}
          onChange={onChange}
          onClose={() => setEditing(false)}
        />
      ) : null}
    </>
  );
}

export default NearbyLocationControl;
