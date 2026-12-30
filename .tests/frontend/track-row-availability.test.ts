import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  trackAvailabilityClass,
  trackStatus,
  type TrackListRow,
} from "../../frontend/src/components/TrackList.tsx";

const row = (fields: Partial<TrackListRow>): TrackListRow => ({
  key: "song",
  title: "Song",
  number: 1,
  onPlay: () => {},
  ...fields,
});

test("track rows separate Library songs, previews and songs that cannot play", () => {
  assert.equal(trackAvailabilityClass(row({})), "");
  assert.equal(trackAvailabilityClass(row({ previewOnly: true })), "is-preview");
  assert.equal(trackAvailabilityClass(row({ previewOnly: true, missing: true })), "is-preview");
  assert.equal(trackAvailabilityClass(row({ missing: true, onPlay: null })), "is-missing");
  assert.equal(trackAvailabilityClass(row({ previewOnly: true, onPlay: null })), "is-missing");
});

test("a missing preview gives its reason without replacing a more specific status", () => {
  assert.equal(trackStatus(row({ previewOnly: true })), null);
  const missing = row({ previewOnly: true, onPlay: null });
  assert.equal(trackStatus(missing)?.label, "No preview");
  const status = { label: "Downloading", kind: "active" as const };
  assert.equal(trackStatus({ ...missing, status }), status);
});
