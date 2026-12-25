import { musicbrainzGenres } from "../../lib/musicbrainzGenres.ts";
import { genreKey } from "../../lib/genreKey.ts";

const BROAD_TAG_GENRES = ["alternative", "indie", "rap", "rnb"];

const knownGenreKeys = new Set(
  [...musicbrainzGenres, ...BROAD_TAG_GENRES].map(genreKey).filter(Boolean),
);

export const isKnownGenre = (value: string | null | undefined) =>
  knownGenreKeys.has(genreKey(value));

export const listMusicbrainzGenres = () => musicbrainzGenres;
