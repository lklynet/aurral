import * as v from "valibot";
import { appleChartUrl, CHART_SIZE, TRENDING_REGION_CHOICES } from "../lib/trendingRegions.ts";

export function chartSource(path: string) {
  const [, region, kind, extra] = path.split("/");
  if (extra !== undefined || (kind !== "songs" && kind !== "albums")) return null;
  if (!region || !/^[a-z]{2}$/.test(region)) return null;
  if (!TRENDING_REGION_CHOICES.some((choice) => choice === region.toUpperCase())) return null;
  return {
    url: appleChartUrl(region, kind),
    storeChart: `https://itunes.apple.com/${region}/rss/top${kind}/limit=${CHART_SIZE}/json`,
  };
}

const label = v.object({ label: v.string() });
const entry = v.object({
  id: v.object({ attributes: v.object({ "im:id": v.string() }) }),
  "im:name": label,
  "im:artist": v.object({
    ...label.entries,
    attributes: v.optional(v.object({ href: v.optional(v.string()) })),
  }),
  "im:image": v.optional(v.array(label)),
  "im:releaseDate": v.optional(label),
  category: v.optional(v.object({ attributes: label })),
});
const storeFeed = v.object({
  feed: v.object({ entry: v.array(v.fallback(v.nullable(entry), null)) }),
});

export function storeChartResponse(data: unknown) {
  const parsed = v.safeParse(storeFeed, data);
  if (!parsed.success) return null;
  const results = parsed.output.feed.entry.flatMap((item) => {
    if (!item) return [];
    const artist = item["im:artist"];
    const genre = item.category?.attributes.label;
    return [
      {
        id: item.id.attributes["im:id"],
        name: item["im:name"].label,
        artistName: artist.label,
        artistId: artist.attributes?.href?.match(/\/(\d+)(?:\?|$)/)?.[1],
        artworkUrl100: item["im:image"]?.at(-1)?.label,
        releaseDate: item["im:releaseDate"]?.label.slice(0, 10),
        genres: genre ? [{ name: genre }] : [],
      },
    ];
  });
  return results.length ? Response.json({ feed: { results } }) : null;
}
