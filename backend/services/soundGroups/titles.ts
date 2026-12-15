import { maximumWeightColumns } from "../maximumWeightColumns.ts";
import { at } from "../audioProfiles/at.ts";
import type { Song } from "./group.ts";

const styles = {
  rock: ["rock"],
  indie: ["indierock", "indie", "indiepop", "indiefolk", "indiedance"],
  indiepop: ["indiepop", "indiepoprock", "twee", "chamberpop"],
  alt: ["alternativerock", "alternative", "alternrock", "alternative&indie"],
  electro: [
    "electronic",
    "electronica",
    "dance",
    "house",
    "dancepop",
    "synthpop",
    "electropop",
    "indietronica",
    "disco",
  ],
  synth: ["synthpop", "electropop", "newwave", "synthwave", "citypop", "nudisco", "disco"],
  pop: ["pop", "synthpop", "dancepop", "jpop", "poprock", "indiepop"],
  poprock: ["poprock", "powerpop", "britpop"],
  punk: ["punk", "punkrock", "hardcorepunk", "skatepunk", "poppunk", "garagepunk"],
  poppunk: ["poppunk", "skatepunk"],
  emo: ["emo", "emocore", "screamo", "midwestemo"],
  hardcore: ["hardcorepunk", "hardcore", "posthardcore", "screamo"],
  metal: [
    "metal",
    "metalcore",
    "numetal",
    "heavymetal",
    "alternativemetal",
    "deathcore",
    "progressivemetal",
    "melodicmetalcore",
    "deathmetal",
  ],
  metalcore: ["metalcore", "melodicmetalcore", "deathcore"],
  posthardcore: ["posthardcore"],
  disco: ["disco", "nudisco", "italodisco"],
  folk: ["folk", "folkrock", "indiefolk"],
};
type Style = keyof typeof styles;
type Cue = keyof ReturnType<typeof cues>;

const titles: [string, Style[], Cue[]][] = [
  ["Indie Nights", ["indie"], ["mid", "warm", "groove"]],
  ["Indie Dance", ["indie"], ["dance", "beat", "bass"]],
  ["Indie Rock", ["indie", "rock"], ["bright"]],
  ["Indie Pop", ["indie", "indiepop"], ["punchy"]],
  ["Indie Folk", ["folk", "indie"], ["dynamic"]],
  ["Slow Indie", ["indie"], ["slow", "mellow"]],
  ["Quiet Hours", ["indie"], ["mellow", "dynamic", "warm"]],
  ["Daybreak", ["indie"], ["dynamic", "punchy"]],
  ["Soft Focus", ["indie"], ["warm", "wide"]],
  ["College Radio", ["indie", "alt"], ["bright", "drive"]],
  ["Mirrorball", ["synth"], ["beat", "groove", "bass"]],
  ["Synth Pop", ["synth", "pop"], ["beat"]],
  ["Night Shift", ["electro"], ["bass", "warm"]],
  ["Dance Pop", ["electro", "pop"], ["beat"]],
  ["Disco", ["disco"], ["groove"]],
  ["Electronica", ["electro"], ["wide"]],
  ["Club Hours", ["electro"], ["bass", "groove", "dance"]],
  ["Pop Rock", ["poprock"], ["bright"]],
  ["Pop in Stereo", ["pop"], ["wide", "bright"]],
  ["Alt Pop", ["alt", "pop"], ["groove"]],
  ["Slow Pop", ["pop"], ["slow", "mellow"]],
  ["Soft Pop", ["pop"], ["warm", "mellow"]],
  ["Left of Pop", ["pop"], ["dynamic"]],
  ["Alternative", ["alt"], ["steady"]],
  ["Alternative Rock", ["alt", "rock"], ["bright"]],
  ["Amplified", ["alt"], ["bright", "drive"]],
  ["Alt Rock Radio", ["alt"], ["steady", "dynamic"]],
  ["Overdrive", ["alt"], ["fast", "drive"]],
  ["Low Light", ["alt"], ["warm", "dynamic"]],
  ["Drive", ["rock"], ["bright", "fast"]],
  ["Loud Rock", ["rock"], ["wide", "bright"]],
  ["Guitar Pop", ["poprock", "indie"], ["bright"]],
  ["Feedback", ["rock"], ["bright", "drive"]],
  ["Distortion", ["rock", "punk"], ["drive"]],
  ["Punk Rock", ["punk", "rock"], ["bright"]],
  ["Punk", ["punk"], ["drive"]],
  ["Pop Punk", ["poppunk"], ["bright"]],
  ["Punk Club", ["punk"], ["bass", "drive"]],
  ["Fast Punk", ["punk"], ["fast", "drive"]],
  ["All Ages", ["punk", "emo"], ["bright"]],
  ["Hardcore", ["hardcore"], ["drive"]],
  ["Double Time", ["hardcore"], ["fast"]],
  ["The Pit", ["hardcore"], ["bold", "fast"]],
  ["Post-Hardcore", ["posthardcore"], ["bold"]],
  ["Emo", ["emo"], ["bright"]],
  ["Emo & Pop Punk", ["emo", "poppunk"], ["drive"]],
  ["Emo After Hours", ["emo"], ["warm"]],
  ["Heavy", ["metal"], ["bold"]],
  ["Modern Metal", ["metal"], ["modern"]],
  ["Metalcore", ["metalcore"], ["bold"]],
  ["Riff", ["metal"], ["bright", "wide"]],
  ["Pressure", ["metal"], ["bass", "drive"]],
  ["Full Contact", ["metal", "hardcore"], ["fast"]],
  ["Low End", ["metal"], ["bass", "steady"]],
  ["90s Alternative", ["alt"], ["nineties"]],
  ["2000s Alternative", ["alt"], ["noughties"]],
  ["2000s Rock", ["rock"], ["noughties"]],
  ["2000s Pop Punk", ["poppunk"], ["noughties"]],
  ["2000s Indie", ["indie"], ["noughties"]],
  ["2010s Indie", ["indie"], ["tens"]],
  ["2010s Pop", ["pop"], ["tens"]],
  ["80s Pop", ["pop"], ["eighties"]],
];

const average = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const i = Math.floor(values.length / 2);
  return (at(values, i) + at(values, Math.floor((values.length - 1) / 2))) / 2;
}

function measures({ features: f }: Song) {
  return [
    average(f.slice(1, 4)),
    average(f.slice(9, 12)),
    at(f, 12),
    -at(f, 37),
    at(f, 16) - average(f.slice(17, 20)),
  ];
}

function percentiles(library: Song[]) {
  const ranks = new Map(library.map((song) => [song, measures(song)]));
  for (let i = 0; i < 5; i++) {
    const sorted = [...ranks.values()].sort((a, b) => at(a, i) - at(b, i));
    for (let j = 0; j < sorted.length;) {
      let end = j + 1;
      while (end < sorted.length && at(sorted, end)[i] === at(sorted, j)[i]) end++;
      const rank = (j + end - 1) / (2 * (sorted.length - 1));
      while (j < end) at(sorted, j++)[i] = rank;
    }
  }
  return ranks;
}

function cues(songs: Song[], ranks: Map<Song, number[]>) {
  const typical = (i: number) => median(songs.map((s) => ranks.get(s)?.[i] ?? 0));
  const bass = typical(0),
    bright = typical(1),
    wide = typical(2),
    drive = typical(3),
    beat = typical(4);
  const tempo = median(songs.map((s) => s.bpm));
  const close = (bpm: number, spread: number) => Math.max(0, 1 - Math.abs(tempo - bpm) / spread);
  function era(start: number) {
    const share = songs.filter((s) => s.year >= start && s.year < start + 10).length / songs.length;
    return share >= 0.65 ? share : 0;
  }
  return {
    bass,
    bright,
    wide,
    drive,
    beat,
    punchy: beat,
    warm: 1 - bright,
    dynamic: 1 - drive,
    bold: (drive + wide + bright) / 3,
    mellow: 1 - (bright + drive) / 2,
    groove: beat * 0.65 + 0.35 * close(120, 25),
    mid: close(109, 23),
    steady: close(104, 28),
    dance: close(129, 24),
    slow: Math.min(1, (130 - tempo) / 30),
    fast: Math.min(1, (tempo - 125) / 45),
    eighties: era(1980),
    nineties: era(1990),
    noughties: era(2000),
    tens: era(2010),
    modern: era(2020),
  };
}

const weight = (song: Song, style: Style) =>
  Math.max(...styles[style].map((key) => song.tags.get(key) ?? 0));

function scoreStyle(group: Song[], style: Style, base: number) {
  const weights = group.map((s) => weight(s, style));
  if (weights.filter((w) => w >= 0.6).length < Math.round(group.length * 0.3))
    return { strength: 0, share: 0 };
  const share = average(weights);
  return { strength: Math.min(1, share + 0.07 * Math.log2(Math.max(0.3, share / base))), share };
}

export function titlePicker(library: Song[]) {
  const ranks = percentiles(library);
  const baseline = new Map<Style, number>();
  for (const [, genres] of titles)
    for (const key of genres)
      if (!baseline.has(key)) baseline.set(key, average(library.map((song) => weight(song, key))));
  return (songs: Song[]) => {
    const sound = cues(songs, ranks);
    const hits = new Map([...baseline].map(([key, base]) => [key, scoreStyle(songs, key, base)]));
    const matches = new Map<string, number>();
    for (const [title, genres, signals] of titles) {
      const min = genres.length === 1 ? 0.39 : 0.325;
      if (genres.some((key) => (hits.get(key)?.share ?? 0) < min)) continue;
      const feel = signals.map((key) => sound[key]);
      if (Math.min(...feel) < 0.42) continue;
      const style = average(genres.map((key) => hits.get(key)?.strength ?? 0));
      const eraBonus = signals.some((key) =>
        ["modern", "eighties", "nineties", "noughties", "tens"].includes(key),
      )
        ? 0.1
        : 0;
      const score = 0.57 * style + 0.43 * average(feel) + 0.018 * (feel.length - 1) + eraBonus;
      if (score >= 0.635) matches.set(title, score);
    }
    return matches;
  };
}

export function assignTitles(
  rows: { title: string | null; group: Song[] }[],
  pick: ReturnType<typeof titlePicker>,
) {
  const reserved = new Set(rows.map((r) => r.title));
  const open = rows.filter((row) => !row.title);
  const scores = open.map((row) => {
    const matches = pick(row.group);
    return [
      ...titles.map(([title]) => (reserved.has(title) ? 0 : (matches.get(title) ?? 0))),
      ...open.map(() => 0),
    ];
  });
  for (const [i, col] of maximumWeightColumns(scores).entries()) {
    if (at(scores, i)[col]) at(open, i).title = at(titles, col)[0];
  }
}
