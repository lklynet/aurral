import * as v from "valibot";
import { BlockList, isIP } from "node:net";
import { artistShows, matchNearbyShows, type ArtistInput } from "../../lib/nearbyShows.ts";
import {
  buildLocationLabel,
  coordinateSchema,
  isLikelyUsZip,
  nearbyLocationSchema,
  normalizeUsZip,
  sanitizeCountryCode,
  sanitizeZipCode,
  toPostalLocation,
  zipLookupSchema,
  type NearbyLocation,
} from "../../lib/showLocation.ts";
import { http, HttpError } from "../../lib/http.ts";
import { dbOps } from "../db/helpers/index.ts";
import createCache from "./apiClients/simpleCache.ts";
import { getShows } from "./providers/metadataProvider.ts";
import { runSharedInflight, type InflightRequests } from "./sharedInflight.ts";
import { readOne } from "./integrationData.ts";

const optionalString = v.optional(v.string());
const nominatimSearchSchema = v.array(
  v.looseObject({
    lat: coordinateSchema,
    lon: coordinateSchema,
    address: v.optional(
      v.looseObject({
        city: optionalString,
        town: optionalString,
        village: optionalString,
        state: optionalString,
        country_code: optionalString,
      }),
    ),
  }),
);

const ipLookupSchema = v.looseObject({
  error: v.optional(v.unknown()),
  reason: v.nullish(v.string()),
  success: v.optional(v.boolean()),
  message: v.nullish(v.string()),
  postal: v.nullish(v.string()),
  city: v.nullish(v.string()),
  region: v.nullish(v.string()),
  region_code: v.nullish(v.string()),
  country_code: v.nullish(v.string()),
  latitude: coordinateSchema,
  longitude: coordinateSchema,
});

const nearbyLocationKey = (userId: number) => `user:${userId}:nearbyLocation`;

export const rememberNearbyLocation = (userId: number, location: NearbyLocation | null) =>
  dbOps.setJSONSetting(nearbyLocationKey(userId), location);

export const getRememberedNearbyLocation = (userId: number) =>
  dbOps.getJSONSetting(nearbyLocationKey(userId), v.nullable(nearbyLocationSchema));

const ipLocationCache = createCache<NearbyLocation>(24 * 60 * 60);
const zipLocationCache = createCache<NearbyLocation>(24 * 60 * 60);
const zipLocationInflight: InflightRequests<NearbyLocation | null> = new Map();
const ipLocationInflight: InflightRequests<NearbyLocation> = new Map();
const nonPublicAddresses = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const) {
  nonPublicAddresses.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
] as const) {
  nonPublicAddresses.addSubnet(network, prefix, "ipv6");
}

const getPublicRequestIp = (req: { ip?: string } | undefined) => {
  const ip = String(req?.ip || "")
    .trim()
    .replace(/^::ffff:/i, "")
    .toLowerCase();
  const family = isIP(ip);
  if (!family) return "";
  return nonPublicAddresses.check(ip, family === 6 ? "ipv6" : "ipv4") ? "" : ip;
};

const fetchZippopotamLocation = async (
  normalizedZip: string,
  normalizedCountryCode: string,
  signal: AbortSignal,
): Promise<NearbyLocation | null> => {
  if (!isLikelyUsZip(normalizedZip) || (normalizedCountryCode && normalizedCountryCode !== "US")) {
    return null;
  }
  try {
    const response = await http.get(
      `https://api.zippopotam.us/us/${encodeURIComponent(normalizedZip)}`,
      {
        timeoutMs: 5000,
        headers: IP_LOOKUP_HEADERS,
        signal,
      },
    );
    const place = readOne(zipLookupSchema, response.data, {
      service: "Zippopotam",
      endpoint: "/us",
    }).places?.[0];
    return place ? toPostalLocation(place, normalizedZip, "US") : null;
  } catch {
    return null;
  }
};

type NominatimResult = v.InferOutput<typeof nominatimSearchSchema>[number];

const toNominatimLocation = (
  result: NominatimResult,
  normalizedZip: string,
  normalizedCountryCode: string,
): NearbyLocation => {
  const address = result.address ?? {};
  const location: NearbyLocation = {
    source: "zip",
    resolved: true,
    postalCode: normalizedZip,
    city: address.city || address.town || address.village || null,
    region: address.state || null,
    regionCode: null,
    countryCode: address.country_code?.toUpperCase() || normalizedCountryCode || null,
    latitude: result.lat != null ? Number(result.lat) : null,
    longitude: result.lon != null ? Number(result.lon) : null,
  };
  location.label = buildLocationLabel(location);
  return location;
};

const fetchNominatimLocation = async (
  normalizedZip: string,
  normalizedCountryCode: string,
  signal: AbortSignal,
): Promise<NearbyLocation | null> => {
  try {
    const response = await http.get("https://nominatim.openstreetmap.org/search", {
      query: {
        postalcode: normalizedZip,
        countrycodes:
          normalizedCountryCode.toLowerCase() || (isLikelyUsZip(normalizedZip) ? "us" : undefined),
        format: "jsonv2",
        addressdetails: 1,
        limit: 1,
      },
      timeoutMs: 6000,
      headers: IP_LOOKUP_HEADERS,
      signal,
    });
    const [result] = readOne(nominatimSearchSchema, response.data, {
      service: "Nominatim",
      endpoint: "/search",
    });
    return result ? toNominatimLocation(result, normalizedZip, normalizedCountryCode) : null;
  } catch {
    return null;
  }
};

const resolveZipLocation = async (zipCode: unknown, countryCode: unknown) => {
  const zip = sanitizeZipCode(zipCode);
  if (!zip) return null;
  const normalizedCountryCode = sanitizeCountryCode(countryCode);
  const normalizedZip = isLikelyUsZip(zip) ? normalizeUsZip(zip) : zip;
  const cacheKey = `${normalizedCountryCode || "auto"}:${normalizedZip}`;
  const cached = zipLocationCache.get(cacheKey);
  if (cached) return cached;
  return runSharedInflight(zipLocationInflight, cacheKey, async (signal) => {
    const location =
      (await fetchZippopotamLocation(normalizedZip, normalizedCountryCode, signal)) ??
      (await fetchNominatimLocation(normalizedZip, normalizedCountryCode, signal));
    if (location) zipLocationCache.set(cacheKey, location);
    return location;
  });
};

const IPAPI_COOLDOWN_MS = 60 * 60 * 1000;
const IP_LOOKUP_HEADERS = {
  Accept: "application/json",
  "User-Agent": "Aurral/1.0 (+https://github.com/lklynet/aurral)",
};
let ipapiCooldownUntil = 0;

const toIpLocation = (data: v.InferOutput<typeof ipLookupSchema>): NearbyLocation => {
  const location: NearbyLocation = {
    source: "ip",
    resolved: true,
    postalCode: sanitizeZipCode(data.postal),
    city: data.city || null,
    region: data.region || null,
    regionCode: data.region_code || null,
    countryCode: data.country_code || null,
    latitude: data.latitude != null ? Number(data.latitude) : null,
    longitude: data.longitude != null ? Number(data.longitude) : null,
  };
  location.label = buildLocationLabel(location);
  return location;
};

const fetchIpApiLocation = async (publicIp: string, signal: AbortSignal) => {
  const endpoint = publicIp ? `/${publicIp}/json/` : "/json/";
  const response = await http.get(`https://ipapi.co${endpoint}`, {
    timeoutMs: 5000,
    headers: IP_LOOKUP_HEADERS,
    signal,
  });
  const data = readOne(ipLookupSchema, response.data, { service: "ipapi", endpoint });
  if (data.error) {
    throw new Error(data.reason || "IP lookup failed");
  }
  return toIpLocation(data);
};

const fetchIpWhoisLocation = async (publicIp: string, signal: AbortSignal) => {
  const endpoint = publicIp ? `/${publicIp}` : "/";
  const response = await http.get(`https://ipwho.is${endpoint}`, {
    timeoutMs: 5000,
    headers: IP_LOOKUP_HEADERS,
    signal,
  });
  const data = readOne(ipLookupSchema, response.data, { service: "ipwho.is", endpoint });
  if (data.success === false) {
    throw new Error(data.message || "IP lookup failed");
  }
  return toIpLocation(data);
};

const resolveIpLocation = async (publicIp: string) => {
  const cacheKey = publicIp || "server";
  const cached = ipLocationCache.get(cacheKey);
  if (cached) return cached;
  return runSharedInflight(ipLocationInflight, cacheKey, async (signal) => {
    let location: NearbyLocation;
    if (Date.now() < ipapiCooldownUntil) {
      location = await fetchIpWhoisLocation(publicIp, signal);
    } else {
      try {
        location = await fetchIpApiLocation(publicIp, signal);
      } catch (error) {
        if (error instanceof HttpError && error.response?.status === 429) {
          ipapiCooldownUntil = Date.now() + IPAPI_COOLDOWN_MS;
        }
        location = await fetchIpWhoisLocation(publicIp, signal);
      }
    }
    ipLocationCache.set(cacheKey, location);
    return location;
  });
};

export const resolveLocation = async (
  choice: { ip: string } | { zip: string; country?: string },
): Promise<NearbyLocation> => {
  if ("ip" in choice) return resolveIpLocation(getPublicRequestIp(choice));
  const zipCode = sanitizeZipCode(choice.zip);
  const countryCode = sanitizeCountryCode(choice.country);
  return (
    (await resolveZipLocation(zipCode, countryCode)) || {
      source: "zip",
      resolved: false,
      postalCode: zipCode,
      city: null,
      region: null,
      regionCode: null,
      countryCode: countryCode || (isLikelyUsZip(zipCode) ? "US" : null),
      latitude: null,
      longitude: null,
      label: zipCode,
    }
  );
};

export const getNearbyShows = (
  location: NearbyLocation,
  library: ArtistInput[],
  recommended: ArtistInput[],
  trending: ArtistInput[],
) => matchNearbyShows(location, library, recommended, trending, getShows);

export const getArtistShows = async (userId: number, mbid: string) => {
  const events = await getShows({ artist: mbid });
  if (!events.length) return [];
  const location = getRememberedNearbyLocation(userId);
  return artistShows(events, location);
};
