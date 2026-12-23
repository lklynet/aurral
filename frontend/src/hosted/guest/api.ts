import { Hono, type MiddlewareHandler } from "hono";
import { playlistRoutes } from "./playlists.ts";
import { exploreRoutes } from "./explore.ts";
import { discovery } from "./discover.ts";
import { showsRoutes } from "./shows.ts";
import { trendingRoutes } from "./trending.ts";
import { HTTPException } from "hono/http-exception";
import { taste } from "./taste.ts";
import { entities } from "./entities.ts";
import { GuestStorageError, guestKey } from "./storage.ts";
import { bumpLibraryFavoritesGeneration, queryClient, queryKeys } from "../../queryClient.ts";

function refreshGuest(playlistChange: boolean, otherTab = false) {
  const keys = [
    queryKeys.discovery(0),
    queryKeys.exploreArtists(0),
    queryKeys.playlistShelf(0),
    queryKeys.releases(),
    queryKeys.nearbyShows(0),
  ];
  if (playlistChange) keys.push(["playlists"], ["search", "library"]);
  if (otherTab) {
    bumpLibraryFavoritesGeneration();
    keys.push(
      queryKeys.trendingPrefix,
      queryKeys.artistShows(),
      queryKeys.myPlaylistOrder(0),
      queryKeys.libraryFavorites,
      queryKeys.catalogFavorites,
      queryKeys.libraryViewPrefix,
      queryKeys.tasteFeedback(0),
    );
  }
  for (const queryKey of keys) void queryClient.invalidateQueries({ queryKey });
}

if (typeof window !== "undefined")
  window.addEventListener("storage", (event) => {
    if (event.key === guestKey || event.key === null) refreshGuest(true, true);
  });

const refreshAfterWrite: MiddlewareHandler = async (c, next) => {
  await next();
  if (c.req.method !== "GET" && c.res.ok) refreshGuest(c.req.path.startsWith("/api/playlists/"));
};

const app = new Hono()
  .basePath("/api")
  .route("/", showsRoutes)
  .route("/", trendingRoutes)
  .use("/discover/*", refreshAfterWrite)
  .use("/playlists/*", refreshAfterWrite)
  .route("/", entities)
  .route("/", taste)
  .route("/", discovery)
  .route("/", exploreRoutes)
  .route("/", playlistRoutes);
app.notFound((c) => {
  if (import.meta.env.DEV) console.warn("Unavailable in guest mode", c.req.method, c.req.path);
  return c.json({ error: "Connect to a server to use this feature." }, 404);
});

export const guestRequest = async (url: string, init: RequestInit): Promise<Response> =>
  app.request(url, init);

app.onError((error, c) => {
  if (error instanceof GuestStorageError)
    return c.json({ error: error.message, message: error.message }, 507);
  if (import.meta.env.DEV) console.warn("Guest request failed", c.req.path, error);
  if (error instanceof HTTPException)
    return c.json({ error: "Could not load the catalog." }, error.status);
  return c.json({ error: "Could not complete the request." }, 500);
});
app
  .get("/library/lookup/:id", (c) =>
    c.json({
      exists: false,
      artist: null,
      albums: [],
      libraryArtistId: null,
      ownedAlbums: [],
      ownedTracks: [],
      appearsOnTracks: [],
      fromLibraryIndex: true,
    }),
  )
  .post("/library/lookup/batch", async (c) =>
    c.json(
      Object.fromEntries((await c.req.json<{ mbids: string[] }>()).mbids.map((id) => [id, false])),
    ),
  )
  .post("/library/albums/lookup/batch", (c) => c.json({}))
  .get("/library", (c) =>
    c.json({ artists: [], albums: [], tracks: [], total: 0, items: [], hasMore: false }),
  )
  .get("/library/favorites", (c) =>
    c.json({
      artistIds: [],
      albumIds: [],
      songIds: [],
      playlistSongs: [],
      library: { artists: [], albums: [], tracks: [] },
    }),
  );
