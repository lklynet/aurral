const { history, location, document } = globalThis;
const paths = {
  welcome: "welcome",
  overview: "library/overview",
  friends: "friends",
  tasks: "account/tasks",
  workers: "account/workers",
  blocked: "blocklist",
  bridge: "discover/bridge",
  mix: "discover/mix",
  radio: "radio",
  albums: "library/albums",
  artists: "library/artists",
  tracks: "library/tracks",
  genres: "library/genres",
  artist: "library/artist",
  album: "album",
  genre: "library/genre",
  lookup: "library/find",
  favorites: "favorites",
  discover: "",
  recent: "discover/recent",
  popular: "discover/popular",
  releases: "discover/releases",
  trending: "discover/trending",
  charts: "discover/trending/artists",
  chartalbums: "discover/trending/albums",
  chartgenres: "discover/trending/genres",
  chartgenre: "discover/trending/genres",
  browse: "discover/playlists",
  collection: "discover/playlists",
  search: "search",
  catalog: "artist",
  release: "release",
  label: "label",
  shows: "shows/all",
  people: "people",
  person: "people",
  wrapped: "wrapped",
  activity: "activity",
  flows: "flows",
  templates: "flows/templates",
  playlists: "playlists",
  playlist: "library/playlists",
  account: "account",
  sessions: "account/sessions",
  plugins: "account/plugins",
  plugin: "plugins",
  history: "history",
  lyrics: "lyrics",
};
const nested = new Set([
  "plugin",
  "mix",
  "radio",
  "bridge",
  "artist",
  "album",
  "genre",
  "lookup",
  "catalog",
  "person",
  "playlist",
  "collection",
  "label",
  "release",
  "chartgenre",
  "lyrics",
]);
function parsePath(path) {
  if (path === "library" || path === "library/") return ["overview", ""];
  for (const [route, base] of Object.entries(paths)) {
    if (!nested.has(route) && path === base) return [route, ""];
    if (nested.has(route) && path.startsWith(base + "/"))
      return [route, decodeURIComponent(path.slice(base.length + 1))];
  }
  return ["tracks", ""];
}
const sorts = ["name", "artist", "newest", "played", "plays", "released"];
function order(search, route) {
  const sort = search.get("sort");
  if (sorts.includes(sort)) return sorts.indexOf(sort);
  if (/^[0-5]$/.test(sort)) return Number(sort);
  return route === "albums" ? 2 : 0;
}
function validLocation(id, query) {
  return (
    !/[\x00-\x1f]/.test(id + query) && !id.split("/").some((part) => part === "." || part === "..")
  );
}
function restore(receive) {
  const search = new URLSearchParams(location.search);
  const [route, detail] = parsePath(location.pathname.slice(1));
  const id =
    route === "welcome"
      ? search.get("history") || ""
      : route === "favorites"
        ? search.get("type") || ""
        : detail;
  const page = Math.max(1, Math.min(100000, Number.parseInt(search.get("page")) || 1));
  const sort = order(search, route);
  const heading =
    history.state?.heading ||
    {
      welcome: "Pick artists you love",
      discover: "For you",
      overview: "Library",
      browse: "Explore",
      releases: "New releases",
    }[route] ||
    route.charAt(0).toUpperCase() + route.slice(1);
  const query = search.get(route === "discover" ? "genre" : "q") || "";
  const descending = search.get("dir") === "desc" || search.get("desc") === "1";
  const settings = globalThis.AurralShared.normalizeSettingsPath(search.get("settings"));
  if (validLocation(settings || "", "")) receive(11, Number(settings !== null), settings || "");
  if (validLocation(id, query))
    receive(6, 0, [route, page, sort, descending, id, query, heading].join("\t"));
}
export function connect(receive) {
  globalThis.addEventListener("popstate", () => restore(receive));
  restore(receive);
}
export function setSettings(path) {
  const url = new URL(location.href);
  const had = url.searchParams.has("settings");
  if (path === undefined) url.searchParams.delete("settings");
  else url.searchParams.set("settings", path);
  history[!had && path !== undefined ? "pushState" : "replaceState"](history.state, "", url);
}
function address([route, page, sort, desc, id, query]) {
  const search = new URLSearchParams();
  const settings = new URLSearchParams(location.search).get("settings");
  if (settings !== null) search.set("settings", settings);
  if (page !== "1") search.set("page", page);
  const defaultSort = route === "albums" ? "2" : "0";
  if (sort !== defaultSort) search.set("sort", sorts[sort]);
  if (desc === "true") search.set("dir", "desc");
  if (query) search.set(route === "discover" ? "genre" : "q", query);
  if (route === "welcome" && id) search.set("history", id);
  if (route === "favorites" && id) search.set("type", id);
  const path =
    "/" +
    paths[route] +
    (id && route !== "welcome" && route !== "favorites"
      ? "/" +
        (route === "plugin"
          ? id.split("/").map(encodeURIComponent).join("/")
          : encodeURIComponent(id))
      : "");
  return [path, path + (search.size ? "?" + search : "")];
}
export function navigate(args) {
  const [path, url] = address(args);
  const heading = args[6];
  document.title = heading + " · Aurral";
  const method =
    !history.state ||
    (location.pathname === "/welcome" && path === "/") ||
    location.pathname === path
      ? "replaceState"
      : "pushState";
  history[method]({ heading }, "", url);
}
