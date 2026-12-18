import { ruleValues, type SmartRecipe, type SmartRule } from "../../../../../lib/smartPlaylist.ts";

export type ListeningFacet = "favorites" | "notPlayedRecently" | "neverPlayed" | "addedRecently";

export type FacetState = {
  genres: string[];
  decades: number[];
  artists: string[];
  listening: Record<ListeningFacet, boolean>;
  otherRules: SmartRule[];
  match: SmartRecipe["match"];
  seeds: number[];
  sort: SmartRecipe["sort"];
  limit: number;
  perArtist?: number;
};

export const MAX_GENRE_VALUE_LENGTH = 180;

const emptyListening = (): Record<ListeningFacet, boolean> => ({
  favorites: false,
  notPlayedRecently: false,
  neverPlayed: false,
  addedRecently: false,
});

export function genreKey(value: string) {
  return value.toLowerCase().replace(/[\s_-]/g, "");
}

function parseDecadeRange(rule: SmartRule): number[] | null {
  if (rule.field !== "year" || rule.op !== "between" || !rule.to) return null;
  const start = Number(rule.value);
  const end = Number(rule.to);
  if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
  if (start < 1900 || start % 10 !== 0 || end % 10 !== 9 || end < start + 9) return null;
  const decades: number[] = [];
  for (let d = start; d <= end; d += 10) decades.push(d);
  return decades;
}

function matchListeningRule(rule: SmartRule): ListeningFacet | null {
  if (rule.field === "favorite" && rule.op === "is" && rule.value === "Favorite track") {
    return "favorites";
  }
  if (rule.field === "lastPlayed" && rule.op === "never") return "neverPlayed";
  if (rule.field === "lastPlayed" && rule.op === "not in the last" && rule.value === "30") {
    return "notPlayedRecently";
  }
  if (rule.field === "added" && rule.op === "in the last" && rule.value === "30") {
    return "addedRecently";
  }
  return null;
}

type SeenSets = { genres: Set<string>; artists: Set<string>; decades: Set<number> };

function consumeRule(rule: SmartRule, state: FacetState, seen: SeenSets) {
  if (rule.field === "genre" && rule.op === "is") {
    for (const item of ruleValues("genre", rule.value)) {
      const key = genreKey(item);
      if (!seen.genres.has(key)) {
        seen.genres.add(key);
        state.genres.push(item);
      }
    }
    return;
  }

  const decades = parseDecadeRange(rule);
  if (decades) {
    for (const d of decades) seen.decades.add(d);
    return;
  }

  if (rule.field === "artist" && rule.op === "is") {
    const key = rule.value.toLowerCase();
    if (!seen.artists.has(key)) {
      seen.artists.add(key);
      state.artists.push(rule.value);
    }
    return;
  }

  const listening = matchListeningRule(rule);
  if (listening) {
    state.listening[listening] = true;
    return;
  }

  state.otherRules.push(rule);
}

export function parseRecipeFacets(recipe: SmartRecipe | null): FacetState {
  if (!recipe) {
    return {
      genres: [],
      decades: [],
      artists: [],
      listening: emptyListening(),
      otherRules: [],
      match: "all",
      seeds: [],
      sort: "Shuffle",
      limit: 50,
    };
  }

  const state: FacetState = {
    genres: [],
    decades: [],
    artists: [],
    listening: emptyListening(),
    otherRules: [],
    match: recipe.match,
    seeds: [...recipe.seeds],
    sort: recipe.sort,
    limit: recipe.limit,
    perArtist: recipe.perArtist,
  };

  if (recipe.match === "any" && recipe.rules.length > 1) {
    state.otherRules = [...recipe.rules];
    return state;
  }

  const seen: SeenSets = { genres: new Set(), artists: new Set(), decades: new Set() };
  for (const rule of recipe.rules) consumeRule(rule, state, seen);

  if (state.listening.neverPlayed) state.listening.notPlayedRecently = false;
  state.decades = [...seen.decades].sort((a, b) => a - b);
  if (!state.otherRules.length) state.match = "all";
  return state;
}

function packDecades(decades: number[]): SmartRule[] {
  const sorted = [...new Set(decades)].sort((a, b) => a - b);
  const rules: SmartRule[] = [];
  for (const decade of sorted) {
    const prev = rules[rules.length - 1];
    if (prev && Number(prev.to) === decade - 1) {
      prev.to = String(decade + 9);
    } else {
      rules.push({ field: "year", op: "between", value: String(decade), to: String(decade + 9) });
    }
  }
  return rules;
}

export function buildRecipeFromFacets(state: FacetState): SmartRecipe {
  const rules: SmartRule[] = [];

  if (state.genres.length) {
    rules.push({ field: "genre", op: "is", value: state.genres.join(", ") });
  }

  rules.push(...packDecades(state.decades));

  for (const artist of state.artists) {
    rules.push({ field: "artist", op: "is", value: artist });
  }

  if (state.listening.favorites) {
    rules.push({ field: "favorite", op: "is", value: "Favorite track" });
  }
  if (state.listening.neverPlayed) {
    rules.push({ field: "lastPlayed", op: "never", value: "" });
  } else if (state.listening.notPlayedRecently) {
    rules.push({ field: "lastPlayed", op: "not in the last", value: "30" });
  }
  if (state.listening.addedRecently) {
    rules.push({ field: "added", op: "in the last", value: "30" });
  }

  rules.push(...state.otherRules);

  return {
    match: state.otherRules.length ? state.match : "all",
    rules,
    seeds: state.seeds,
    sort: state.sort,
    limit: state.limit,
    ...(state.perArtist && { perArtist: state.perArtist }),
  };
}

export function toggleGenre(genres: string[], name: string): string[] {
  const target = genreKey(name);
  if (genres.some((item) => genreKey(item) === target)) {
    return genres.filter((item) => genreKey(item) !== target);
  }
  const next = [...genres, name];
  return next.join(", ").length <= MAX_GENRE_VALUE_LENGTH ? next : genres;
}

export function toggleDecade(decades: number[], decade: number): number[] {
  if (decades.includes(decade)) return decades.filter((d) => d !== decade);
  return [...decades, decade].sort((a, b) => a - b);
}

export function toggleListening(
  listening: Record<ListeningFacet, boolean>,
  key: ListeningFacet,
): Record<ListeningFacet, boolean> {
  const next = { ...listening, [key]: !listening[key] };
  if (key === "neverPlayed" && next.neverPlayed) next.notPlayedRecently = false;
  if (key === "notPlayedRecently" && next.notPlayedRecently) next.neverPlayed = false;
  return next;
}
