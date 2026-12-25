import * as v from "valibot";
import app from "../package.json" with { type: "json" };
import {
  buildLocationLabel,
  isLikelyUsZip,
  locationChoice,
  normalizeUsZip,
  toCoordinates,
  toPostalLocation,
  zipLookupSchema,
  type NearbyLocation,
} from "../lib/showLocation.ts";

type EdgeLocation = {
  latitude?: string;
  longitude?: string;
  city?: string;
  region?: string;
  regionCode?: string;
  country?: string;
};

function fromEdge(cf?: EdgeLocation): NearbyLocation | null {
  const point = toCoordinates(cf?.latitude, cf?.longitude);
  if (!point) return null;
  const area: NearbyLocation = {
    ...point,
    source: "ip",
    resolved: true,
    city: cf?.city || null,
    region: cf?.region || null,
    regionCode: cf?.regionCode || null,
    countryCode: cf?.country || null,
    postalCode: null,
  };
  return { ...area, label: buildLocationLabel(area) };
}

const postalDistricts = {
  GB: /^([A-Z]{1,2}\d[A-Z\d]?)\d[A-Z]{2}$/,
  CA: /^([A-Z]\d[A-Z])\d[A-Z]\d$/,
};

function postalArea(zip: string, country: string | undefined, edgeCountry?: string) {
  const compact = zip.toUpperCase().replaceAll(" ", "");
  const preferred = country?.toUpperCase();
  for (const [code, pattern] of Object.entries(postalDistricts)) {
    if (preferred && preferred !== code) continue;
    const district = pattern.exec(compact)?.[1];
    if (district) return { country: code, postalCode: district };
  }
  if ((!preferred || preferred === "US") && isLikelyUsZip(zip))
    return { country: "US", postalCode: normalizeUsZip(zip) };
  return { country: preferred || edgeCountry || "", postalCode: zip };
}

async function fromPostalCode(zip: string, { country, postalCode }: ReturnType<typeof postalArea>) {
  const url = `https://api.zippopotam.us/${country.toLowerCase()}/${encodeURIComponent(postalCode)}`;
  const result = await fetch(url, {
    signal: AbortSignal.timeout(5000),
    headers: { Accept: "application/json", "User-Agent": `Aurral/${app.version}` },
    redirect: "manual",
    cache: "no-store",
  });
  if (result.status === 404) return null;
  if (!result.ok) throw new Error("Location unavailable");
  const place = v.parse(zipLookupSchema, await result.json()).places?.[0];
  return place ? toPostalLocation(place, zip, country) : null;
}

const respond = (status: number, location: NearbyLocation | null = null) =>
  Response.json(location, { status, headers: { "Cache-Control": "no-store" } });

function found(location: NearbyLocation | null) {
  if (!location || !toCoordinates(location.latitude, location.longitude)) return respond(404);
  return respond(200, location);
}

function validBody(request: Request) {
  return (
    request.headers.get("content-type")?.split(";")[0] === "application/json" &&
    Number(request.headers.get("content-length")) <= 512
  );
}

export async function resolveGuestLocation(request: Request & { cf?: EdgeLocation }) {
  if (!validBody(request)) return respond(400);
  const input = v.safeParse(locationChoice, await request.json().catch(() => null));
  if (!input.success || input.output.mode === "none") return respond(400);
  if (input.output.mode === "ip") return found(fromEdge(request.cf));
  const { zip, country } = input.output;
  const area = postalArea(zip, country, request.cf?.country);
  if (!/^[A-Z]{2}$/.test(area.country) || !/^[a-z0-9][a-z0-9 -]{0,11}$/i.test(zip))
    return respond(400);
  try {
    return found(await fromPostalCode(zip, area));
  } catch {
    return respond(502);
  }
}
