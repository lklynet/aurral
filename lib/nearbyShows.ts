import * as v from "valibot";
import { toCoordinates, type NearbyLocation } from "./showLocation.ts";

const concertSchema = v.looseObject({
  id: v.string(),
  eventName: v.string(),
  url: v.pipe(v.string(), v.regex(/^https?:\/\//i)),
  image: v.nullable(v.string()),
  date: v.string(),
  time: v.nullable(v.string()),
  dateTime: v.nullable(v.string()),
  venueName: v.nullable(v.string()),
  city: v.nullable(v.string()),
  region: v.nullable(v.string()),
  latitude: v.nullable(v.number()),
  longitude: v.nullable(v.number()),
  artists: v.array(v.looseObject({ name: v.string(), mbid: v.string() })),
});

export const concertsSchema = v.looseObject({ shows: v.array(concertSchema) });

type Concert = v.InferOutput<typeof concertSchema>;

export function upcomingShows(shows: Concert[]) {
  const now = Date.now();
  return shows.filter(({ date, dateTime }) => Date.parse(dateTime || `${date}T23:59:59Z`) >= now);
}

export type ArtistInput = { name: string; mbid?: string | null; id?: string | null };
type ArtistSource = "library" | "recommended" | "trending";

const DEFAULT_RADIUS_MILES = 250;
const EARTH_RADIUS_MILES = 3958.8;
const toArtistKey = (value: unknown) =>
  String(value || "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/^the /, "")
    .replace(/ /g, "");

type Coordinates = NonNullable<ReturnType<typeof toCoordinates>>;

const milesBetween = (from: Coordinates, to: Coordinates) => {
  const radians = Math.PI / 180;
  const latitude = (to.latitude - from.latitude) * radians;
  const longitude = (to.longitude - from.longitude) * radians;
  const h =
    Math.sin(latitude / 2) ** 2 +
    Math.cos(from.latitude * radians) *
      Math.cos(to.latitude * radians) *
      Math.sin(longitude / 2) ** 2;
  return 2 * EARTH_RADIUS_MILES * Math.asin(Math.sqrt(h));
};

const buildArtistMap = (artistsBySource: [ArtistSource, ArtistInput[] | undefined][]) => {
  const map = new Map<string, { name: string; sourceType: ArtistSource }>();
  for (const [sourceType, artists] of artistsBySource) {
    for (const artist of artists || []) {
      const name = artist.name.trim();
      const key = artist.mbid || artist.id || toArtistKey(name);
      if (key && !map.has(key)) map.set(key, { name, sourceType });
    }
  }
  return map;
};

function artistMatch(map: ReturnType<typeof buildArtistMap>, artist: Concert["artists"][number]) {
  const identified = map.get(artist.mbid);
  if (identified?.sourceType === "library") return identified;
  const named = map.get(toArtistKey(artist.name));
  return named?.sourceType === "library" ? named : (identified ?? named);
}

const sortShows = <
  Show extends { dateTime: string | null; date: string | null; distance: number | null },
>(
  shows: Show[],
) =>
  shows.sort((a, b) => {
    const aTime = a.dateTime || a.date || "";
    const bTime = b.dateTime || b.date || "";
    if (aTime !== bTime) return aTime.localeCompare(bTime);
    return (a.distance ?? Number.POSITIVE_INFINITY) - (b.distance ?? Number.POSITIVE_INFINITY);
  });

const showDetails = (event: Concert) => ({
  id: event.id,
  url: event.url,
  date: event.date,
  time: event.time,
  dateTime: event.dateTime,
  venueName: event.venueName,
  city: event.city,
  region: event.region,
});

export const matchNearbyShows = async (
  location: NearbyLocation,
  library: ArtistInput[],
  recommended: ArtistInput[],
  trending: ArtistInput[],
  getShows: (area: { lat: number; lon: number }) => Promise<Concert[]>,
) => {
  const origin = toCoordinates(location.latitude, location.longitude);
  if (!origin) return [];
  const artistMap = buildArtistMap([
    ["library", library],
    ["recommended", recommended],
    ["trending", trending],
  ]);
  if (!artistMap.size) return [];
  const events = await getShows({
    lat: Math.round(origin.latitude),
    lon: Math.round(origin.longitude),
  });
  const shows = [];
  for (const event of events) {
    const matches = new Map<string, ArtistSource>();
    for (const artist of event.artists) {
      const match = artistMatch(artistMap, artist);
      if (match) matches.set(match.name, match.sourceType);
    }
    const venue = toCoordinates(event.latitude, event.longitude);
    if (!matches.size || !venue) continue;
    const miles = milesBetween(origin, venue);
    if (miles > DEFAULT_RADIUS_MILES) continue;
    shows.push({
      ...showDetails(event),
      eventName: event.eventName,
      image: event.image,
      distance: Math.round(miles),
      artistNames: [...matches.keys()],
      sourceTypes: [...new Set(matches.values())],
    });
  }
  return sortShows(shows);
};

export const artistShows = (events: Concert[], location: NearbyLocation | null | undefined) => {
  const origin = toCoordinates(location?.latitude, location?.longitude);
  const shows = sortShows(
    events.map((event) => ({
      ...showDetails(event),
      distance:
        origin && event.latitude != null && event.longitude != null
          ? Math.round(
              milesBetween(origin, { latitude: event.latitude, longitude: event.longitude }),
            )
          : null,
    })),
  );
  const nearest = shows
    .filter((show) => show.distance !== null && show.distance <= DEFAULT_RADIUS_MILES)
    .sort((a, b) => (a.distance ?? 0) - (b.distance ?? 0))[0];
  return [
    ...(nearest ? [{ ...nearest, near: true }] : []),
    ...shows.filter((show) => show !== nearest).map((show) => ({ ...show, near: false })),
  ];
};
