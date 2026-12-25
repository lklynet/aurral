import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import {
  artistShows,
  concertsSchema,
  matchNearbyShows,
  upcomingShows,
} from "../../../../lib/nearbyShows.ts";
import { locationChoice, nearbyLocationSchema } from "../../../../lib/showLocation.ts";
import { catalogDocument } from "./catalog.ts";
import { discover, preferences } from "./discover.ts";
import { editGuest, readGuest } from "./storage.ts";

async function shows(query: URLSearchParams) {
  try {
    const result = await catalogDocument("shows?" + query, concertsSchema);
    return upcomingShows(result.shows);
  } catch (error) {
    if (error instanceof HTTPException && error.status === 404) return [];
    throw error;
  }
}

async function resolveLocation(input: v.InferOutput<typeof locationChoice>) {
  if (input.mode === "none") return null;
  const response = await fetch("/catalog/location", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "omit",
    referrerPolicy: "no-referrer",
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify(input),
  });
  if (response.status === 400 || response.status === 404) return null;
  if (!response.ok) throw new HTTPException(502);
  return v.parse(nearbyLocationSchema, await response.json());
}

export const showsRoutes = new Hono()
  .get("/artists/:id/shows", async (c) => {
    const events = await shows(new URLSearchParams({ artist: c.req.param("id") }));
    return c.json({ shows: artistShows(events, readGuest().location) });
  })
  .put("/discover/nearby-shows/location", async (c) => {
    const input = v.parse(locationChoice, await c.req.json());
    const location = await resolveLocation(input);
    if (!location && input.mode !== "none")
      return c.json(
        {
          error: "Location not found",
          message:
            input.mode === "zip" ? "ZIP or postal code not found." : "Couldn’t find your location.",
        },
        400,
      );
    editGuest((state) => {
      state.location = location;
    });
    return c.json({ location });
  })
  .get("/discover/nearby-shows", async (c) => {
    const { location = null } = readGuest();
    if (!location) return c.json({ configured: true, location, shows: [] });
    const prefs = preferences();
    const discovery = await discover(prefs).catch(() => null);
    const matches = await matchNearbyShows(
      location,
      prefs.savedArtists,
      discovery?.recommendations ?? [],
      discovery?.globalTop ?? [],
      ({ lat, lon }) => shows(new URLSearchParams({ lat: String(lat), lon: String(lon) })),
    );
    return c.json({ configured: true, location, shows: matches });
  });
