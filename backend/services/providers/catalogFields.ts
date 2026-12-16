import * as v from "valibot";
import { albumSchema, artistDetailSchema } from "./metadataMappers.ts";

const names = (values?: (string | null | undefined)[] | null) =>
  values?.filter(Boolean).join("|") || undefined;

export function catalogFields(key: string, value: unknown) {
  if (key.includes("/v1/artist/") && v.is(artistDetailSchema, value)) {
    return JSON.stringify({
      type: value.type,
      listeners: value.listeners,
      rating: value.rating?.value,
      top: value.topTracks?.map((track) => track.recordingId),
      similar: names(value.similar?.map((artist) => artist.name)),
    });
  }
  if (key.includes("/v1/album/") && v.is(albumSchema, value)) {
    return albumFields(value);
  }
  return null;
}

function albumFields(value: v.InferOutput<typeof albumSchema>) {
  const popular = new Set<string>();
  const releases = value.releases?.map((release) => {
    for (const track of release.tracks ?? [])
      if (track.popular && track.recordingId) popular.add(track.recordingId);
    return {
      id: release.id,
      status: release.status,
      country: names(release.country),
      labels: names(release.labels?.map((label) => label.name)) ?? names(release.label),
      catalog: names(release.labels?.map((label) => label.catalogNumber)),
      media: names(release.media?.map((m) => m.format)),
    };
  });
  return JSON.stringify({
    type: value.type,
    versions: value.secondaryTypes && (names(value.secondaryTypes) ?? "Studio"),
    labels: names(value.labels?.map((label) => label.name)),
    listeners: value.listeners,
    rating: value.rating?.value,
    popular: [...popular],
    releases,
  });
}
