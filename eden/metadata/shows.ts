import type { Artist } from "../outside/music.ts";
const TOUR = [
  {
    city: "Seattle",
    stateCode: "WA",
    venue: "Climate Pledge Arena",
    latitude: 47.6221,
    longitude: -122.354,
  },
  {
    city: "Vancouver",
    stateCode: "BC",
    venue: "Rogers Arena",
    latitude: 49.2778,
    longitude: -123.1088,
  },
  {
    city: "Portland",
    stateCode: "OR",
    venue: "Moda Center",
    latitude: 45.5316,
    longitude: -122.6668,
  },
  {
    city: "San Francisco",
    stateCode: "CA",
    venue: "Chase Center",
    latitude: 37.768,
    longitude: -122.3877,
  },
  {
    city: "Los Angeles",
    stateCode: "CA",
    venue: "Kia Forum",
    latitude: 33.9583,
    longitude: -118.3417,
  },
  { city: "Denver", stateCode: "CO", venue: "Ball Arena", latitude: 39.7487, longitude: -105.0077 },
  {
    city: "Chicago",
    stateCode: "IL",
    venue: "United Center",
    latitude: 41.8807,
    longitude: -87.6742,
  },
  {
    city: "New York",
    stateCode: "NY",
    venue: "Madison Square Garden",
    latitude: 40.7505,
    longitude: -73.9934,
  },
];

export function tourFor(artist: Artist) {
  if (artist.ended) return [];
  return TOUR.map((stop, index) => {
    const date = new Date(
      Date.now() + (30 + (artist.number % 60) + index * 3) * 86_400_000,
    ).toISOString();
    const id = `eden-tour-${artist.number}-${index}`;
    return {
      id,
      eventName: `${artist.name} Live`,
      image: artist.image,
      url: `https://www.ticketmaster.com/event/${id}`,
      date: date.slice(0, 10),
      time: index === 5 ? null : "20:00:00",
      dateTime: date,
      venueName: stop.venue,
      city: stop.city,
      region: stop.stateCode,
      latitude: stop.latitude,
      longitude: stop.longitude,
      artists: [{ name: artist.name, mbid: artist.id }],
    };
  });
}
