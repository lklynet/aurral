export type WelcomeArtist = { id: string; name: string; image?: string | null };

export type ArtistChoice = WelcomeArtist & {
  picked?: boolean;
  related?: "loading" | "shown" | "failed";
};

export const welcomeArtists: WelcomeArtist[] = [
  { id: "f4abc0b5-3f7a-4eff-8f78-ac078dbce533", name: "Billie Eilish" },
  { id: "381086ea-f511-4aba-bdf9-71c753dc5077", name: "Kendrick Lamar" },
  { id: "a74b1b7f-71a5-4011-9441-d0b5e4122711", name: "Radiohead" },
  { id: "859d0860-d480-4efd-970c-c05d5f1776b8", name: "Beyoncé" },
  { id: "89aa5ecb-59ad-46f5-b3eb-2d424e941f19", name: "Bad Bunny" },
  { id: "5b11f4ce-a62d-471e-81fc-a69a8278c7da", name: "Nirvana" },
  { id: "272989c8-5535-492d-a25c-9f58803e027f", name: "SZA" },
  { id: "056e4f3e-d505-4dad-8ec1-d04f521cbb56", name: "Daft Punk" },
  { id: "20244d07-534f-4eff-b4d4-930878889970", name: "Taylor Swift" },
  { id: "65f4f0c5-ef9e-490c-aee3-909e7ae6b2ab", name: "Metallica" },
  { id: "1d543e07-d0d2-4834-a8db-d65c50c2a856", name: "Dolly Parton" },
  { id: "c8b03190-306c-4120-bb0b-6f2ebfc06ea9", name: "The Weeknd" },
  { id: "bd13909f-1c29-4c27-a874-d4aaf27c5b1a", name: "Fleetwood Mac" },
  { id: "0d79fe8e-ba27-4859-bb8c-2f255f346853", name: "BTS" },
  { id: "561d854a-6a28-4aa7-8c99-323e6ce46c2a", name: "Miles Davis" },
];

export function insertRelatedArtists(
  grid: ArtistChoice[],
  pick: ArtistChoice,
  related: { id: string | null; name: string; image?: string | null }[] | null,
) {
  const index = grid.indexOf(pick);
  if (index < 0) return grid;
  const seen = new Set(grid.map((artist) => artist.id));
  const additions: WelcomeArtist[] = [];
  for (const artist of related ?? []) {
    if (!artist.id || seen.has(artist.id)) continue;
    seen.add(artist.id);
    additions.push({ ...artist, id: artist.id });
    if (additions.length === 4) break;
  }
  const next = grid.slice();
  next.splice(index, 1, { ...pick, related: related ? "shown" : "failed" }, ...additions);
  return next;
}
