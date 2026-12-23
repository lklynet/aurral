import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
const frontend = createRequire(new URL("../../../../frontend/package.json", import.meta.url));
const icons = frontend("@untitledui/icons");
const { renderToStaticMarkup } = frontend("react-dom/server");
const { createElement } = frontend("react");
const names = {
  ban: "SlashCircle01",
  columns: "Columns03",
  drop: "Drop",
  smartphone: "Phone01",
  airplay: "Airplay",
  folder: "Folder",
  bell: "Bell01",
  ringing: "BellRinging04",
  headphones: "Headphones01",
  laptop: "Laptop01",
  monitor: "Monitor01",
  database: "Database01",
  download: "Download01",
  puzzle: "PuzzlePiece01",
  external: "LinkExternal01",
  logout: "LogOut01",
  alert: "AlertCircle",
  copy: "Copy01",
  eye: "Eye",
  sun: "Sun",
  moon: "Moon01",
  trash: "Trash01",
  edit: "Edit03",
  radioOn: "CheckCircle",
  sliders: "Sliders04",
  minimize: "Minimize01",
  refresh: "RefreshCw01",
  grip: "DotsGrid",
  share: "Share07",
  mic: "Microphone01",
  radio: "Signal01",
  check: "CheckCircle",
  waveform: "Waves",
  sparkles: "Stars01",
  ticket: "Ticket01",
  menu: "Menu01",
  activity: "Activity",
  layout: "LayoutBottom",
  rail: "LayoutRight",
  shuffle: "Shuffle01",
  filter: "FilterLines",
  down: "ChevronDown",
  expand: "Maximize01",
  dots: "DotsVertical",
  hidden: "EyeOff",
  stop: "Square",
  "books.vertical": "BookClosed",
  "heart.fill": "Heart",
  heart: "Heart",
  "list.bullet": "List",
  "play.fill": "Play",
  "music.note": "MusicNote01",
  "pause.circle.fill": "PauseCircle",
  "play.circle.fill": "PlayCircle",
  "backward.end.fill": "SkipBack",
  "forward.end.fill": "SkipForward",
  repeat: "Repeat01",
  "speaker.slash": "VolumeX",
  "speaker.wave.2": "VolumeMax",
  "chevron.left": "ChevronLeft",
  "chevron.right": "ChevronRight",
  "arrow.down": "ArrowNarrowDown",
  "arrow.up": "ArrowNarrowUp",
  ellipsis: "DotsHorizontal",
  house: "Home02",
  safari: "Compass",
  person: "User01",
  clock: "Clock",
  gear: "Settings01",
  magnifyingglass: "SearchMd",
  calendar: "Calendar",
  globe: "Globe01",
  "square.stack": "Grid01",
  "chart.bar": "BarChart01",
  "person.2": "Users01",
  "arrow.left": "ArrowLeft",
  plus: "Plus",
  xmark: "X",
};
const svg = {};
for (const [key, name] of Object.entries(names)) {
  svg[key] = renderToStaticMarkup(
    createElement(icons[name], { xmlns: "http://www.w3.org/2000/svg", size: 64, strokeWidth: 1.5 }),
  );
}
for (const [key, path] of Object.entries({
  azDown: "M4 17 3 16 7 20 11 16 M7 20V4 M14 10l3-6 3 6m-5-2h4m-5 6h6l-6 6h6",
  azUp: "M3 8l4-4 4 4M7 4v16M14 10l3-6 3 6m-5-2h4m-5 6h6l-6 6h6",
}))
  svg[key] =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="64" height="64" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="' +
    path +
    '"/></svg>';
const marks = readFileSync(
  new URL("../../../../frontend/src/components/icons.tsx", import.meta.url),
  "utf8",
);
const devices = marks
  .split("export function Devices(")[1]
  .split("<IconSvg {...props}>")[1]
  .split("</IconSvg>")[0];
svg.devices =
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
  devices +
  "</svg>";
svg.repeatOne = svg.devices.replace(
  devices,
  marks
    .split("export function Repeat1(")[1]
    .split("<IconSvg {...props}>")[1]
    .split("</IconSvg>")[0],
);
const smart = readFileSync(
  new URL("../../../../frontend/src/components/SmartPlaybackIcon.tsx", import.meta.url),
  "utf8",
);
const stops = Array.from(
  smart.matchAll(/\[([\d.]+), "(#[\da-f]+)"\]/g),
  ([, offset, color]) => '<stop offset="' + offset + '" stop-color="' + color + '"/>',
).join("");
svg.smart =
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24" fill="none"><defs><linearGradient id="smart">' +
  stops +
  '</linearGradient></defs><path d="' +
  smart.match(/\sd="(M[^"]+)"/)[1] +
  '" stroke="url(#smart)" stroke-width="2.85" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const github = marks.split("export function GitHub(")[1].match(/<path d="([^"]+)"/)[1];
svg.github =
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24"><path fill="currentColor" d="' +
  github +
  '"/></svg>';
const providers = readFileSync(
  new URL("../../../../frontend/src/components/aurralAccount/ProviderIcons.tsx", import.meta.url),
  "utf8",
);
for (const id of ["google", "github", "discord"]) {
  const icon = providers.split('id === "' + id + '"')[1].match(/<svg [\s\S]+?<\/svg>/)[0];
  svg[id] = icon
    .replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" ')
    .replaceAll('="16"', '="64"');
}
for (const [key, name] of Object.entries({
  spotify: "spotify",
  youtube: "youtube-music",
  listenbrainz: "listenbrainz",
})) {
  svg[key] = readFileSync(
    new URL("../../../../frontend/images/logos/" + name + "-color.svg", import.meta.url),
    "utf8",
  );
}
const sources = readFileSync(
  new URL("../../../../frontend/src/pages/WelcomeHistory.tsx", import.meta.url),
  "utf8",
);
for (const key of ["navidrome", "plex", "jellyfin"]) {
  svg[key] = sources
    .split(key + ": {")[1]
    .match(/<svg [\s\S]+?<\/svg>/)[0]
    .replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" ')
    .replace("strokeWidth", "stroke-width")
    .replace("strokeLinecap", "stroke-linecap")
    .replace("fillRule", "fill-rule");
}
svg.save =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="64" height="64" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h10M3 11h7M3 16h5m10 2V5l4-1v4l-4 1"/><ellipse cx="15" cy="18" rx="3" ry="2"/></svg>';
svg.logo = readFileSync(
  new URL("../../../../frontend/public/arralogo.svg", import.meta.url),
  "utf8",
);
svg.pause =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="64" height="64" fill="currentColor"><path d="M7 5h3v14H7zM14 5h3v14h-3z"/></svg>';
svg.bars =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="64" height="64"><path stroke="currentColor" stroke-width="2.7" stroke-linecap="round" d="M3 9v4M8 3v10M13 7v6"/></svg>';
svg.playing =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" width="64" height="64"><rect width="48" height="48" rx="4" fill="black" fill-opacity=".66"/><path stroke="currentColor" stroke-width="3" stroke-linecap="round" d="M19 25v6M24 19v12M29 23v8"/></svg>';
for (const k of ["play.fill", "heart.fill", "forward.end.fill", "backward.end.fill"])
  svg[k] = svg[k].replace('fill="none"', 'fill="currentColor"');
writeFileSync(process.argv[2], "export default " + JSON.stringify(svg));
