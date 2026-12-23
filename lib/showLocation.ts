import * as v from "valibot";

export const locationChoice = v.variant("mode", [
  v.object({ mode: v.literal("none") }),
  v.object({ mode: v.literal("ip") }),
  v.object({
    mode: v.literal("zip"),
    zip: v.pipe(v.string(), v.trim(), v.nonEmpty()),
    country: v.optional(v.string()),
  }),
]);

export const nearbyLocationSchema = v.object({
  source: v.picklist(["ip", "zip"]),
  resolved: v.boolean(),
  postalCode: v.nullable(v.string()),
  city: v.nullable(v.string()),
  region: v.nullable(v.string()),
  regionCode: v.nullable(v.string()),
  countryCode: v.nullable(v.string()),
  latitude: v.nullable(v.number()),
  longitude: v.nullable(v.number()),
  label: v.optional(v.string()),
});
export type NearbyLocation = v.InferOutput<typeof nearbyLocationSchema>;

const optionalString = v.optional(v.string());
export const coordinateSchema = v.nullish(v.union([v.number(), v.string()]));

export const zipLookupSchema = v.looseObject({
  places: v.optional(
    v.array(
      v.looseObject({
        "place name": optionalString,
        state: optionalString,
        "state abbreviation": optionalString,
        latitude: coordinateSchema,
        longitude: coordinateSchema,
      }),
    ),
  ),
});

export const sanitizeZipCode = (value: unknown) =>
  String(value || "")
    .trim()
    .replace(/[^a-zA-Z0-9 -]/g, "")
    .slice(0, 12);

export const isLikelyUsZip = (value: unknown) =>
  /^\d{5}(-\d{4})?$/.test(String(value || "").trim());

export const normalizeUsZip = (value: unknown) =>
  String(value || "")
    .trim()
    .split("-")[0] ?? "";

export const sanitizeCountryCode = (value: unknown) => {
  const country = String(value || "")
    .trim()
    .replace(/[^a-zA-Z]/g, "")
    .toUpperCase();
  return country.length === 2 ? country : "";
};

export const buildLocationLabel = (location: NearbyLocation) =>
  [location.city, location.regionCode || location.region, location.countryCode]
    .filter(Boolean)
    .join(", ") ||
  location.postalCode ||
  "Your area";

export const toCoordinates = (latitude: unknown, longitude: unknown) => {
  if (latitude == null || latitude === "" || longitude == null || longitude === "") return null;
  const point = { latitude: Number(latitude), longitude: Number(longitude) };
  return Number.isFinite(point.latitude) && Number.isFinite(point.longitude) ? point : null;
};

type ZipPlace = NonNullable<v.InferOutput<typeof zipLookupSchema>["places"]>[number];

export const toPostalLocation = (
  place: ZipPlace,
  normalizedZip: string,
  countryCode: string,
): NearbyLocation => {
  const location: NearbyLocation = {
    source: "zip",
    resolved: true,
    postalCode: normalizedZip,
    city: place["place name"] || null,
    region: place.state || null,
    regionCode: place["state abbreviation"] || null,
    countryCode,
    latitude: place.latitude != null ? Number(place.latitude) : null,
    longitude: place.longitude != null ? Number(place.longitude) : null,
  };
  location.label = buildLocationLabel(location);
  return location;
};
