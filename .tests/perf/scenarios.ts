import { uuid, type seedPerfPlayer } from "./seed.ts";
import { workloads, type Workload } from "./workloads.ts";
import { isRecord } from "../../lib/isRecord.ts";

export type PerfContext = {
  artistId: number;
  albumId: number;
  trackId: number;
  lastAlbumPage: number;
  lastTrackPage: number;
  iteration: number;
  playerTracks: ReturnType<typeof seedPerfPlayer>;
  playlistId: string;
  missingTrackJobId: string;
  editPlaylist: { id: string; songIds: string[][] };
  albumCoverUrls: string[];
  customArtworkUrl: string;
  cachedProxyImageUrl: string;
};

const library = (params: Record<string, string | number | boolean>) =>
  `/api/library?${new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)]))}`;

export type HttpScenario = {
  name: string;
  random?: true;
  writes?: true;
  activeJobs?: number;
  finishedUnicodeJobs?: number;
  coldDiscovery?: true;
  listenBrainz?: true;
  method?: "POST" | "HEAD" | "PUT";
  range?: string;
  check?: (body: unknown, path: string) => void;
  json?: object | ((context: PerfContext) => object);
  expectedStatus?: number;
  requests: (context: PerfContext) => string[];
};

export const DISCOVER_ARTIST = "90000000-0000-4000-8000-000000000001";
export const PERF_LABEL = "90000000-0000-4000-8000-000000000020";
export const DISCOVER_ALBUM = "90000000-0000-4000-8000-000000000002";
const SIMILAR_ARTIST = "90000000-0000-4000-8000-000000000003";

export const hostedCatalogScenarios = [
  { path: `artist/${DISCOVER_ARTIST}?token=private`, origin: `artist/${DISCOVER_ARTIST}` },
  { path: `album/${DISCOVER_ALBUM}`, origin: `album/${DISCOVER_ALBUM}` },
  {
    path: `label/${PERF_LABEL}?sort=dateAsc&type=Album&offset=100`,
    origin: `label/${PERF_LABEL}?limit=100&offset=100&sort=dateAsc&type=Album`,
  },
  { path: "search?q=FKA++Twigs&limit=900", origin: "search?q=fka+twigs&limit=50" },
  { path: "genre/hip-hop", origin: "genre/hip-hop" },
  {
    path: "charts/us/songs?limit=500",
    origin: "charts/us/songs",
  },
  {
    path: "charts/gb/albums",
    origin: "charts/gb/albums",
  },
  {
    path: "chart-ids?keys=apple-artist:12,apple-album:45",
    origin: "ids?keys=apple-album%3A45%2Capple-artist%3A12",
  },
  { path: "shows?lat=30&lon=-97&zip=78702", origin: "shows?lat=30&lon=-97" },
  { path: `shows?artist=${DISCOVER_ARTIST}`, origin: `shows?artist=${DISCOVER_ARTIST}` },
  { path: "fresh-releases", origin: "fresh-releases" },
  { path: "editorial", origin: "editorial" },
  { path: "editorial-artists/90", origin: "editorial-artists/90" },
  {
    path: "editorial/fresh-pop/0?v=0123456789abcdef0",
    origin: "editorial/fresh-pop/0?v=0123456789abcdef0",
  },
  { path: "playlists", origin: "playlists" },
  { path: "playlist-artists/90", origin: "playlist-artists/90" },
  {
    path: "playlists/essentials-rock/1?v=1123456789abcdef0",
    origin: "playlists/essentials-rock/1?v=1123456789abcdef0",
  },
  { path: "community", origin: "https://aurral.org/v1/playlists" },
  {
    path: `community/${DISCOVER_ALBUM}`,
    origin: `https://aurral.org/v1/playlists/${DISCOVER_ALBUM}`,
  },
  {
    path: "preview?artist=Radiohead&track=Airbag",
    origin: "https://api.deezer.com/search/track?q=Radiohead+Airbag&limit=10",
  },
];

export const hostedLocationScenario = {
  path: "location",
  json: { mode: "zip", zip: "78702", country: "US" },
  origin: "https://api.zippopotam.us/us/78702",
};

export const guestArtworkScenarios = [
  {
    track: { artistMbid: DISCOVER_ARTIST },
    image: `/api/artists/${DISCOVER_ARTIST}/image`,
    source: `/catalog/artist/${DISCOVER_ARTIST}`,
  },
  {
    track: { albumMbid: DISCOVER_ALBUM },
    image: `/api/artists/release-group/${DISCOVER_ALBUM}/cover/image`,
    source: `/catalog/album/${DISCOVER_ALBUM}`,
  },
];

// A faster empty page or a silently clamped batch is a broken benchmark.
const populated = (path: string, length?: number) => (body: unknown) => {
  let value = body;
  if (path) {
    for (const key of path.split(".")) value = isRecord(value) ? value[key] : undefined;
  }
  if (!Array.isArray(value) || (length === undefined ? !value.length : value.length !== length)) {
    throw new Error(`Expected ${length ?? "one or more"} items in ${path || "response"}`);
  }
};

function checkLastPage(body: unknown) {
  if (
    !isRecord(body) ||
    body.hasMore !== false ||
    !Array.isArray(body.items) ||
    !body.items.length
  ) {
    throw new Error("Expected a populated final Library page");
  }
}

const pages: HttpScenario[] = [
  { name: "app shell", requests: () => ["/api/health/bootstrap", "/api/auth/me"] },
  {
    name: "library home",
    random: true,
    requests: () => ["/api/library/home?compact=true"],
  },
  {
    name: "library albums",
    check: populated("items", 100),
    requests: () => [library({ kind: "albums", page: 1, pageSize: 100, sort: "name" })],
  },
  {
    name: "library albums, last page",
    check: checkLastPage,
    requests: ({ lastAlbumPage }) => [
      library({ kind: "albums", page: lastAlbumPage, pageSize: 100, sort: "name" }),
    ],
  },
  {
    name: "library albums, recently added",
    requests: () => [library({ kind: "albums", page: 1, pageSize: 100, sort: "newest" })],
  },
  {
    name: "discover jump back in",
    requests: () => [library({ kind: "albums", page: 1, pageSize: 6, sort: "played" })],
  },
  {
    name: "library artists",
    requests: () => [library({ kind: "artists", page: 1, pageSize: 100, sort: "name" })],
  },
  {
    name: "smart repeat",
    requests: () => ["/api/library/stream/perf:album:0/perf:track:0?smartRepeat=1"],
  },
  {
    name: "library file downloads",
    method: "HEAD",
    requests: () => [
      "/api/library/file-downloads/album/perf:album:0",
      "/api/library/file-downloads/track/perf:album:0/perf:track:0",
    ],
  },
  { name: "library artist list", requests: () => ["/api/library/artists"] },
  {
    name: "library tracks",
    check: populated("items", 100),
    requests: () => [
      library({ kind: "tracks", page: 1, pageSize: 100, sort: "name", availableOnly: true }),
    ],
  },
  {
    name: "library tracks, last page",
    check: checkLastPage,
    requests: ({ lastTrackPage }) => [
      library({
        kind: "tracks",
        page: lastTrackPage,
        pageSize: 100,
        sort: "name",
        availableOnly: true,
      }),
    ],
  },
  {
    name: "library artist and track sorts",
    requests: () => [
      library({ kind: "artists", page: 1, pageSize: 100, sort: "plays" }),
      library({ kind: "artists", page: 1, pageSize: 100, sort: "released" }),
      library({ kind: "tracks", page: 1, pageSize: 100, sort: "played", availableOnly: true }),
      library({ kind: "tracks", page: 1, pageSize: 100, sort: "released", availableOnly: true }),
    ],
  },
  { name: "library genres", requests: () => [library({ kind: "genres", page: 1, pageSize: 100 })] },
  {
    name: "library genre filter",
    requests: () => [library({ kind: "albums", page: 1, pageSize: 100, genre: "Jazz" })],
  },
  {
    name: "library status filter",
    requests: () => [
      library({ kind: "albums", page: 1, pageSize: 100, status: "missing" }),
      library({ kind: "artists", page: 1, pageSize: 100, status: "missing" }),
    ],
  },
  {
    name: "library filter",
    requests: () => [library({ kind: "albums", page: 1, pageSize: 100, query: "Album 0004" })],
  },
  {
    name: "artist page",
    requests: ({ artistId }) => [
      library({ kind: "albums", artistId, page: 1, pageSize: 100 }),
      library({ kind: "tracks", artistId, page: 1, pageSize: 100, availableOnly: true }),
      library({
        kind: "tracks",
        artistId,
        page: 1,
        pageSize: 10,
        sort: "plays",
        availableOnly: true,
      }),
      `/api/library/artists/${artistId}/plays`,
      `/api/library/artists/${artistId}/appearances`,
    ],
  },
  {
    name: "album page",
    requests: ({ albumId }) => [
      library({ kind: "tracks", albumId, page: 1, pageSize: 100, availableOnly: false }),
    ],
  },
  {
    name: "favorites",
    requests: () => ["/api/library/favorites/page?type=all&page=1&pageSize=100&direction=asc"],
  },
  { name: "search", requests: () => ["/api/search/library?q=perf%20track%20001&limit=20"] },
  {
    name: "desktop mini player search and play",
    requests: ({ trackId }) => [
      "/api/search/library?q=perf%20track%20001&limit=6",
      `/api/library/favorites/tracks?ids=${trackId}`,
    ],
  },
  {
    name: "track favorites",
    requests: ({ trackId }) => [
      `/api/library/favorites/tracks?ids=${trackId},${trackId + 1},${trackId + 2}`,
    ],
  },
  {
    name: "missing track Library file search",
    check: populated("files"),
    requests: ({ missingTrackJobId }) => [
      `/api/playlists/jobs/${encodeURIComponent(missingTrackJobId)}/library-files?q=perf%20track%20001`,
    ],
  },
  {
    name: "manual search sources",
    requests: ({ missingTrackJobId }) => [
      `/api/playlists/jobs/${encodeURIComponent(missingTrackJobId)}/manual-search/sources?mode=missing`,
    ],
  },
  {
    name: "active downloads",
    activeJobs: 20_000,
    requests: () => ["/api/library/downloads/active"],
  },
  { name: "track download state", requests: () => ["/api/library/downloads/state"] },
  {
    name: "track download state, 20,000 jobs",
    check: populated("tracks", 20000),
    activeJobs: 20_000,
    requests: () => ["/api/library/downloads/state"],
  },
  {
    name: "scoped track download state, 20,000 jobs",
    check: populated("tracks", 12),
    activeJobs: 20_000,
    method: "POST",
    json: {
      albums: Array.from(
        { length: 20 },
        (_, i) => `70000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      ),
      artists: ["80000000-0000-4000-8000-000000000000", "80000000-0000-4000-8000-000000000001"],
      trackMbids: Array.from(
        { length: 12 },
        (_, i) => `60000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      ),
      trackNames: Array.from({ length: 12 }, (_, i) => `active song ${i}`),
    },
    requests: () => ["/api/library/downloads/state"],
  },
  {
    name: "scoped track download state, 50,000 finished non-ASCII jobs",
    check: populated("tracks", 1),
    finishedUnicodeJobs: 50_000,
    method: "POST",
    json: {
      trackNames: ["東京の歌 0"],
    },
    requests: () => ["/api/library/downloads/state"],
  },
  {
    name: "preview ownership",
    requests: () => [
      "/api/library/downloads/track?artistName=Perf%20Artist%2000000&trackName=Perf%20Track%200000001",
    ],
  },
  { name: "discover recently added", requests: () => ["/api/library/recent"] },
  { name: "discover releases", requests: () => ["/api/library/recent-releases"] },
  {
    name: "releases page",
    requests: () => [
      "/api/library/releases?when=released&limit=24",
      "/api/library/releases?when=released&offset=24&limit=24",
      "/api/library/releases?when=upcoming&limit=24",
    ],
  },
  { name: "discover shows without location", requests: () => ["/api/discover/nearby-shows"] },
  { name: "discover home", requests: () => ["/api/discover/home"] },
  {
    name: "discover artist",
    requests: () => [
      `/api/artists/${DISCOVER_ARTIST}?mode=discography&appearsOnLimit=24`,
      `/api/artists/${DISCOVER_ARTIST}/playlists?catalog=aurral`,
      `/api/artists/${DISCOVER_ARTIST}/shows`,
      `/api/artists/${DISCOVER_ARTIST}/listening?artistName=${encodeURIComponent("Perf Artist 00001")}`,
      `/api/library/lookup/${DISCOVER_ARTIST}`,
    ],
  },
  {
    name: "artist release archive",
    requests: () => [`/api/artists/${DISCOVER_ARTIST}/archive?page=2`],
  },
  {
    name: "discover related artists",
    requests: () => [`/api/discover/explore?seeds=${DISCOVER_ARTIST}`],
  },
  { name: "discover album", requests: () => [`/api/artists/release-group/${DISCOVER_ALBUM}`] },
  {
    name: "discover album tracks",
    check: populated("", 12),
    requests: () => [`/api/artists/release-group/${DISCOVER_ALBUM}/tracks`],
  },
  {
    name: "discover album editions",
    check: populated("editions", 3),
    requests: () => [`/api/artists/release-group/${DISCOVER_ALBUM}/editions`],
  },
  {
    name: "discover search",
    check: populated("items"),
    requests: () => ["/api/search?q=perf&scope=artist"],
  },
  {
    name: "unified search",
    check: populated("tracks"),
    requests: () => ["/api/search/unified?q=perf"],
  },
  { name: "similar artists", requests: () => [`/api/artists/${SIMILAR_ARTIST}/similar`] },
  { name: "playlists", requests: () => ["/api/playlists/status"] },
  {
    name: "playlist tracks",
    check: populated("", 470),
    requests: ({ playlistId }) => [`/api/playlists/jobs/${playlistId.slice("shared:".length)}`],
  },
  {
    name: "restore play queue",
    method: "POST",
    requests: () => ["/api/play-queue/resolve"],
    json: {
      refs: [
        ...Array.from({ length: 100 }, (_, i) => ({
          songId: `song:recording:40000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        })),
        ...Array.from({ length: 50 }, (_, i) => ({ jobId: `perf-job-${i + 1}` })),
        ...Array.from({ length: 50 }, (_, i) => ({ jobId: `missing-${i}` })),
      ],
    },
  },
  { name: "activity snapshot", activeJobs: 600, requests: () => ["/api/requests/snapshot"] },
  {
    name: "activity groups",
    activeJobs: 600,
    requests: () => [
      "/api/requests/snapshot?counts=1",
      "/api/requests/groups",
      "/api/requests/controls",
    ],
  },
  {
    name: "activity page",
    activeJobs: 600,
    requests: () => ["/api/requests/snapshot?counts=1", "/api/requests/items?view=queue"],
  },
  { name: "activity panel", requests: () => ["/api/requests/overview"] },
  {
    name: "activity search",
    requests: () => ["/api/requests/groups", "/api/requests/items?view=search&q=history"],
  },
  {
    name: "activity management",
    requests: () => [
      "/api/requests/controls",
      "/api/playlists/wanted/page?view=missing",
      "/api/playlists/wanted/page?view=upgrades",
    ],
  },
  // Measure the first read before /requests/page fills the shared 15-second cache.
  {
    name: "activity recent and completed jobs",
    check(body, path) {
      if (path === "/api/requests") populated("", 300)(body);
      else populated("items")(body);
    },
    requests: () => ["/api/requests", "/api/requests/items?view=recent&status=completed&offset=25"],
  },
  {
    name: "activity queue",
    requests: () => [
      "/api/requests/page?view=queue&limit=25&refresh=1",
      "/api/requests/page?view=queue&status=review&limit=25",
    ],
  },
  {
    name: "activity wanted",
    requests: () => ["/api/playlists/wanted"],
  },
  { name: "listening history", requests: () => ["/api/users/me/listening-history"] },
  { name: "aurral.org account", requests: () => ["/api/hub-link"] },
  {
    name: "library settings",
    requests: () => [
      "/api/library/files",
      "/api/library/files/read-only-folders",
      "/api/library/monitoring/defaults",
      "/api/library/monitoring/exclusions",
      "/api/friend-libraries",
    ],
  },
  { name: "friend library settings", requests: () => ["/api/friend-libraries"] },
  { name: "own share address", requests: () => ["/api/share-links/origin"] },
  { name: "nightly backup status", requests: () => ["/api/backup/connect"] },
  { name: "playlist file settings", requests: () => ["/api/settings/playlist-files"] },
  {
    name: "slskd key rotation outside Desktop",
    method: "POST",
    expectedStatus: 400,
    requests: () => ["/api/settings/slskd/managed/api-key/rotate"],
  },
  { name: "friends", requests: () => ["/api/hub-link/friends"] },
  { name: "people on this server", requests: () => ["/api/people"] },
  { name: "person profile", requests: () => ["/api/people/mia"] },
  {
    name: "community playlists",
    requests: () => ["/api/discover/playlists/community?catalog=aurral"],
  },
  { name: "aurral.org profile", requests: () => ["/api/hub-link/profiles/mia_k"] },
  { name: "subsonic getArtists", requests: () => ["/rest/getArtists"] },
  {
    name: "subsonic getAlbumList2",
    requests: () => [
      "/rest/getAlbumList2?type=alphabeticalByName&size=100",
      "/rest/getAlbumList2?type=newest&size=100",
      "/rest/getAlbumList2?type=frequent&size=100",
    ],
  },
  {
    name: "subsonic getArtist",
    requests: ({ artistId }) => [`/rest/getArtist?id=artist:perf:artist:${artistId - 1}`],
  },
  {
    name: "subsonic getAlbum",
    requests: ({ albumId }) => [`/rest/getAlbum?id=album:perf:album:${albumId - 1}`],
  },
  {
    name: "subsonic getAlbumInfo2",
    requests: ({ albumId }) => [`/rest/getAlbumInfo2?id=album:perf:album:${albumId - 1}`],
  },
  { name: "subsonic getScanStatus", requests: () => ["/rest/getScanStatus"] },
  {
    name: "subsonic search3",
    requests: () => [
      "/rest/search3?query=Perf%20Track%20001&artistCount=20&albumCount=20&songCount=50",
    ],
  },
  { name: "subsonic getStarred2", requests: () => ["/rest/getStarred2"] },
  {
    name: "subsonic getRandomSongs",
    random: true,
    requests: () => ["/rest/getRandomSongs?size=50"],
  },
  { name: "subsonic getGenres", requests: () => ["/rest/getGenres"] },
  {
    name: "subsonic getSongsByGenre",
    requests: () => ["/rest/getSongsByGenre?genre=Rock&count=100"],
  },
  {
    name: "subsonic playlists",
    requests: ({ playlistId }) => [
      "/rest/getPlaylists",
      `/rest/getPlaylist?id=${encodeURIComponent(playlistId)}`,
    ],
  },
  {
    name: "subsonic edit playlist",
    writes: true,
    requests: ({ editPlaylist, iteration }) => {
      const songIds = editPlaylist.songIds[iteration];
      if (!songIds) throw new Error("subsonic edit playlist ran out of unlinked songs");
      const songs = songIds.map((id) => `&songId=${encodeURIComponent(id)}`).join("");
      return [`/rest/createPlaylist?playlistId=${encodeURIComponent(editPlaylist.id)}${songs}`];
    },
  },
  {
    name: "album Re-search eligibility",
    method: "POST",
    expectedStatus: 404,
    requests: ({ albumId }) => [`/api/library/albums/${albumId}/research`],
  },
  {
    name: "album match",
    requests: ({ albumId }) => [`/api/library/albums/${albumId}/matches`],
  },
  {
    name: "track usage",
    requests: ({ trackId }) => [`/api/library/tracks/${trackId}/usage`],
  },
  {
    name: "track match",
    requests: ({ trackId }) => [`/api/library/tracks/${trackId}/matches`],
  },
  {
    name: "artist match",
    requests: ({ artistId }) => [`/api/library/artists/${artistId}/matches`],
  },
  {
    name: "subsonic getSimilarSongs",
    random: true,
    requests: ({ trackId }) => [`/rest/getSimilarSongs?id=song:${trackId}&count=50`],
  },
  {
    name: "discover recently added albums",
    requests: () => [
      library({
        kind: "albums",
        page: 1,
        pageSize: 20,
        sort: "newest",
        source: "all",
        compact: true,
      }),
    ],
  },
  {
    name: "discover mixes and artists",
    requests: () => [
      "/api/discover",
      "/api/discover/playlists/made-for-you",
      "/api/discover/feedback",
      "/api/discover/favorites",
      "/api/discover/status",
    ],
  },
  {
    name: "ListenBrainz discovery",
    listenBrainz: true,
    requests: () => ["/api/discover/playlists/listenbrainz"],
  },
  { name: "native playlists", requests: () => ["/api/discover/playlists?catalog=aurral"] },
  {
    name: "explore",
    requests: () => ["/api/discover/playlists/explore"],
  },
  {
    name: "explore editorial hubs",
    requests: () => [
      "/api/discover/playlists/explore?category=moods",
      "/api/discover/playlists/explore?category=scenes",
      "/api/discover/playlists/explore?category=labels",
      `/api/discover/playlists/discovery/label-${PERF_LABEL}`,
    ],
  },
  {
    name: "genre channel",
    requests: () => ["/api/discover/playlists/explore?category=genre-jazz"],
  },
  {
    name: "playlist explorer",
    requests: () => [
      "/api/discover/playlists/directory",
      "/api/discover/playlists?catalog=aurral&category=genre-jazz",
    ],
  },
  {
    name: "native playlist tracks",
    requests: () => ["/api/discover/playlists/discovery/1960s-jazz"],
  },
  {
    name: "decades",
    requests: () => ["/api/discover/playlists/explore?category=decades"],
  },
  {
    name: "decade channel",
    requests: () => ["/api/discover/playlists/explore?category=decade-60s"],
  },
  {
    name: "related playlists",
    requests: () => ["/api/discover/playlists/explore?category=playlist-1960s-jazz"],
  },
  {
    name: "native playlist search",
    requests: () => ["/api/search/playlists?catalog=aurral&q=jazz"],
  },
  {
    name: "bridge page suggestions",
    requests: () => ["/api/library/bridge?q="],
  },
  {
    name: "bridge song search",
    requests: () => ["/api/library/bridge?q=track"],
  },
  {
    name: "bridge two songs",
    random: true,
    method: "POST",
    requests: () => ["/api/library/bridge"],
    json: { from: 1, to: 22 },
  },
  {
    name: "bridge two songs, 20 tracks",
    random: true,
    method: "POST",
    requests: () => ["/api/library/bridge"],
    json: { from: 1, to: 22, length: 20 },
  },
  {
    name: "song radio",
    method: "POST",
    random: true,
    requests: () => ["/api/library/radio"],
    json: { trackIds: ["perf:track:1"] },
  },
  {
    name: "song radio with new songs",
    method: "POST",
    random: true,
    requests: () => ["/api/library/radio"],
    json: { trackIds: ["perf:track:1"], newSongs: true },
    check: (body) => {
      if (!isRecord(body) || !Array.isArray(body.newSongs) || body.newSongs.length !== 5)
        throw new Error("Radio answered without new songs");
    },
  },
  {
    name: "playlist radio",
    method: "POST",
    random: true,
    requests: () => ["/api/library/radio"],
    json: ({ playlistId }: PerfContext) => ({ playlistId: playlistId.replace("shared:", "") }),
  },
  {
    name: "smart playlist editor",
    requests: () => [
      "/api/playlists/smart-playlists",
      "/api/playlists/smart-playlists/songs?q=track",
    ],
  },
  {
    name: "smart playlist rule values",
    requests: () => [
      "/api/playlists/smart-playlists/values?field=genre",
      "/api/playlists/smart-playlists/values?field=artist&q=perf",
    ],
  },
  {
    name: "smart playlist preview",
    check: populated("tracks", 25),
    method: "POST",
    json: {
      match: "all",
      rules: [{ field: "lastPlayed", op: "not in the last", value: "30" }],
      sort: "Recently added",
      seeds: [],
      limit: 25,
    },
    requests: () => ["/api/playlists/smart-playlists/preview"],
  },
  {
    name: "smart playlist create",
    writes: true,
    method: "POST",
    json: {
      name: "Smart",
      recipe: { match: "all", rules: [], sort: "Recently added", seeds: [], limit: 25 },
    },
    requests: () => ["/api/playlists/smart-playlists"],
  },
  {
    name: "track preview",
    expectedStatus: 404,
    requests: () => [
      "/api/previews?artistName=Oasis&trackName=Wonderwall&durationMs=258000&prepare=resolve",
    ],
  },
  {
    name: "track download prepare",
    method: "POST",
    expectedStatus: 202,
    json: {
      artistName: "The Used",
      trackName: "I Caught Fire",
      albumName: "In Love and Death",
      durationMs: 205000,
    },
    requests: () => ["/api/library/downloads/track/prepare"],
  },
  {
    name: "plugin placements and personal settings",
    requests: () => ["/api/plugins/actions", "/api/plugins/personal"],
  },
  {
    name: "plugin contextual sections",
    requests: ({ artistId, albumId }) => [
      `/api/plugins/sections/artist?artistId=${artistId}`,
      `/api/plugins/sections/album?albumId=${albumId}`,
      "/api/plugins/sections/discover",
    ],
  },
  {
    name: "plugin search",
    requests: () => ["/api/plugins/search?q=perf"],
  },
  {
    name: "player connect state",
    requests: () => ["/api/player/devices", "/api/player/state"],
  },
  {
    name: "library album cover",
    requests: ({ albumCoverUrls }) => [albumCoverUrls[0]!],
  },
  {
    name: "library album covers warm",
    requests: ({ albumCoverUrls }) => albumCoverUrls,
  },
  {
    name: "custom artwork cover",
    requests: ({ customArtworkUrl }) => [customArtworkUrl],
  },
  {
    name: "cached proxy image",
    requests: ({ cachedProxyImageUrl }) => [cachedProxyImageUrl],
  },
  {
    name: "library owned artist lookup",
    requests: () => [`/api/library/lookup/${uuid(1, 5)}`],
  },
  {
    name: "library artist lookup batch",
    method: "POST",
    json: { mbids: Array.from({ length: 100 }, (_, i) => uuid(1, i)) },
    requests: () => ["/api/library/lookup/batch"],
  },
  {
    name: "library album lookup batch",
    method: "POST",
    json: { mbids: Array.from({ length: 100 }, (_, i) => uuid(3, i)) },
    requests: () => ["/api/library/albums/lookup/batch"],
  },
  {
    name: "library artist details and monitoring",
    requests: () => [
      `/api/library/artists/${uuid(1, 3)}`,
      `/api/library/artists/${uuid(1, 3)}/monitoring`,
      "/api/library/albums?artistId=4",
    ],
  },
  {
    name: "library album details and status",
    requests: () => [
      "/api/library/albums/1",
      "/api/library/albums/1/status",
      "/api/library/tracks?albumId=1",
      "/api/library/tracks/1/files",
    ],
  },
  {
    name: "library favorite tracks",
    check: populated("tracks", 100),
    requests: () => [
      library({ kind: "tracks", favorite: true, page: 2, pageSize: 100, compact: true }),
    ],
  },
  {
    name: "library track search and sort, narrow",
    check: populated("tracks", 100),
    requests: () => [
      library({
        kind: "tracks",
        query: "Track 0000",
        sort: "plays",
        page: 2,
        pageSize: 100,
        compact: true,
      }),
    ],
  },
  {
    name: "library track search and sort, broad",
    check: populated("tracks", 100),
    requests: () => [
      library({
        kind: "tracks",
        query: "Track 000",
        sort: "plays",
        page: 2,
        pageSize: 100,
        compact: true,
      }),
    ],
  },
  {
    name: "favorites collection",
    requests: () => ["/api/library/favorites"],
  },
  {
    name: "favorite badges, 250 tracks",
    requests: ({ playerTracks }) => [
      `/api/library/favorites/tracks?ids=${playerTracks.map((t) => t.libraryTrackId).join(",")}`,
    ],
  },
  {
    name: "search common prefix",
    check: populated("tracks"),
    requests: () => ["/api/search/library?q=perf&limit=50"],
  },
  {
    name: "search no matches",
    check: populated("tracks", 0),
    requests: () => ["/api/search/library?q=missing%20from%20library&limit=50"],
  },
  {
    name: "discover album search, second page",
    check: populated("items", 20),
    requests: () => ["/api/search?scope=album&q=perf&limit=20&offset=20"],
  },
  {
    name: "discover label",
    requests: () => [`/api/labels/${PERF_LABEL}`],
  },
  {
    name: "discover by genre",
    coldDiscovery: true,
    requests: () => [
      "/api/discover/tags?q=jaz",
      "/api/discover/by-tag?tag=Jazz&scope=all&limit=24",
    ],
  },
  {
    name: "trending charts and genre",
    check(body, path) {
      if (path.endsWith("/genres/21")) populated("items", 50)(body);
      else populated("songs.items", 100)(body);
    },
    requests: () => ["/api/discover/trending", "/api/discover/trending/genres/21"],
  },
  {
    name: "artist play all",
    requests: () => [`/api/library/artists/${uuid(1, 4)}/queue`],
    check: populated("tracks"),
  },
  {
    name: "library playback queue",
    check: populated("", 100),
    requests: () => ["/api/library/playback-queue?page=2&pageSize=100"],
  },
  {
    name: "play tracks, next 100",
    method: "POST",
    json: { kind: "tracks", limit: 100, sort: "name", offset: 500 },
    requests: () => ["/api/library/tracks/queue"],
    check: populated("tracks", 100),
  },
  {
    name: "shuffle tracks with exclusions",
    random: true,
    method: "POST",
    json: {
      kind: "tracks",
      limit: 100,
      shuffle: true,
      exclude: Array.from({ length: 500 }, (_, i) => i + 1),
    },
    requests: () => ["/api/library/tracks/queue"],
    check: populated("tracks", 100),
  },
  {
    name: "shuffle albums by genre",
    random: true,
    method: "POST",
    json: { kind: "albums", limit: 100, shuffle: true, genre: "Rock" },
    requests: () => ["/api/library/tracks/queue"],
    check: populated("tracks", 100),
  },
  {
    name: "load saved queue, 100 tracks",
    requests: () => ["/api/play-queue"],
    check: populated("queue.tracks", 100),
  },
  {
    name: "stream start",
    range: "bytes=0-65535",
    expectedStatus: 206,
    requests: () => ["/api/library/stream/1/1"],
  },
  {
    name: "stream seek from playlist",
    range: "bytes=262144-327679",
    expectedStatus: 206,
    requests: () => ["/api/playlists/stream/perf-job-1"],
  },
  {
    name: "album zip download",
    requests: () => ["/api/library/file-downloads/album/perf:album:0"],
  },
  {
    name: "play history, recent and deep",
    requests: () => ["/api/play-events?limit=100", "/api/play-events?limit=100&offset=4000"],
    check: populated("events", 100),
  },
  {
    name: "playlist membership",
    requests: () => [
      "/api/playlists/containing?artistName=Perf%20Artist%2000000&trackName=Perf%20Track%200000001",
    ],
    check: populated("playlists"),
  },
  {
    name: "playlist preview and collaborators",
    requests: ({ playlistId }) => [
      `/api/playlists/jobs/${playlistId.slice("shared:".length)}?limit=20`,
      `/api/playlists/static-playlists/${playlistId.slice("shared:".length)}/people`,
    ],
  },
  {
    name: "playlist recommendations",
    random: true,
    check: populated("tracks", 20),
    requests: ({ playlistId }) => [
      `/api/playlists/static-playlists/${playlistId.slice("shared:".length)}/recommendations?limit=20`,
    ],
  },
  {
    name: "flow templates",
    check: populated("templates"),
    requests: () => ["/api/playlists/flow-templates"],
  },
  {
    name: "completed playlist jobs",
    check: populated("", 7080),
    requests: () => ["/api/playlists/jobs?status=done"],
  },
  {
    name: "activity queue search",
    check: populated("items"),
    activeJobs: 600,
    requests: () => ["/api/requests/items?view=search&q=active%20song"],
  },
  {
    name: "activity queue deep page",
    check: populated("items"),
    activeJobs: 600,
    requests: () => ["/api/requests/items?view=queue&offset=500"],
  },
  {
    name: "album download status batch",
    check: (body) => {
      if (!isRecord(body) || Object.keys(body).length !== 50)
        throw new Error("Expected 50 managed albums");
    },
    activeJobs: 600,
    requests: () => [
      `/api/library/downloads/status?albumIds=${Array.from({ length: 50 }, (_, i) => i + 1).join(",")}`,
    ],
  },
  {
    name: "settings, download clients and background tasks",
    requests: () => [
      "/api/settings",
      "/api/settings/download-clients",
      "/api/settings/storage-health",
      "/api/settings/tasks",
      "/api/library/refresh",
      "/api/playlists/worker/settings",
    ],
  },
  {
    name: "account and listening preferences",
    requests: () => [
      "/api/users/me/discover-layout",
      "/api/users/me/playlist-order",
      "/api/discover/preferences",
      "/api/discover/blocked-tags",
      "/api/play-events/taste-exclusions",
    ],
  },
  {
    name: "subsonic stream seek",
    range: "bytes=131072-196607",
    expectedStatus: 206,
    requests: () => ["/rest/stream?id=song:perf:track:0&format=raw"],
  },
  {
    name: "subsonic getSong",
    requests: () => ["/rest/getSong?id=song:perf:track:1"],
  },
  {
    name: "subsonic getTopSongs",
    requests: () => ["/rest/getTopSongs?artist=Perf%20Artist%2000001&count=50"],
  },
  {
    name: "subsonic getPlayQueue, 100 tracks",
    check: populated("subsonic-response.playQueue.entry", 100),
    requests: () => ["/rest/getPlayQueue"],
  },
  {
    name: "subsonic folder browse",
    requests: () => [
      "/rest/getMusicDirectory?id=root",
      "/rest/getMusicDirectory?id=artist:perf:artist:1",
      "/rest/getMusicDirectory?id=album:perf:album:5",
    ],
  },
  {
    name: "subsonic library sync, 500 songs",
    check: populated("subsonic-response.searchResult3.song", 500),
    requests: () => [
      "/rest/search3?query=&artistCount=0&albumCount=0&songCount=500&songOffset=500",
    ],
  },
  {
    name: "subsonic genre and year filters",
    requests: () => [
      "/rest/getAlbumList2?type=byYear&fromYear=1990&toYear=2010&size=100",
      "/rest/getAlbumList2?type=byGenre&genre=Rock&size=100",
    ],
  },
  {
    name: "save play queue, 250 tracks",
    writes: true,
    method: "PUT",
    json: ({ playerTracks, iteration }: PerfContext) => ({
      device: "perf",
      current: iteration,
      positionMs: 12000,
      streamPaths: playerTracks.map(
        (t) => `/library/stream/${t.libraryAlbumId}/${t.libraryTrackId}`,
      ),
    }),
    requests: () => ["/api/play-queue"],
  },
  {
    name: "record library play",
    writes: true,
    method: "POST",
    expectedStatus: 201,
    json: ({ playerTracks, iteration }: PerfContext) => {
      const t = playerTracks[iteration]!;
      return {
        trackId: t.libraryTrackId,
        title: t.trackName,
        artist: t.artistName,
        album: t.albumName,
        albumId: t.libraryAlbumId,
        streamPath: `/library/stream/${t.libraryAlbumId}/${t.libraryTrackId}`,
        durationMs: 180000,
      };
    },
    requests: () => ["/api/play-events"],
  },
  {
    name: "subsonic scrobble",
    writes: true,
    requests: ({ playerTracks, iteration }) => [
      `/rest/scrobble?id=song:perf:track:${playerTracks[iteration]!.libraryTrackId - 1}`,
    ],
  },
  {
    name: "favorite 50 tracks",
    check: populated("changedIds", 50),
    writes: true,
    method: "POST",
    json: ({ iteration }: PerfContext) => ({
      ids: Array.from({ length: 50 }, (_, i) => `song:perf:track:${1000 + iteration * 50 + i}`),
      starred: true,
    }),
    requests: () => ["/api/library/favorites"],
  },
  {
    name: "enqueue static playlist, 250 tracks",
    writes: true,
    method: "POST",
    json: ({ playerTracks, iteration }: PerfContext) => ({
      name: `Perf import ${iteration}`,
      tracks: playerTracks,
      downloadMissing: false,
    }),
    requests: () => ["/api/playlists/static-playlists"],
  },
  {
    name: "local sign-in",
    writes: true,
    method: "POST",
    json: { username: "test", password: "password" },
    check(body) {
      if (!isRecord(body) || typeof body.token !== "string" || !body.token) {
        throw new Error("Sign-in did not create a session");
      }
    },
    requests: () => ["/api/auth/login"],
  },
  {
    name: "request missing download",
    writes: true,
    method: "POST",
    expectedStatus: 202,
    json: ({ iteration }: PerfContext) => ({
      artistName: "New artist",
      trackName: `New song ${iteration}`,
      albumName: "Missing album",
      durationMs: 180000,
    }),
    requests: () => ["/api/library/downloads/track"],
  },
];

export type Scenario = HttpScenario | Workload;

// Mutations must never change the input to a read benchmark.
export const scenarios: Scenario[] = [
  ...pages.filter((s) => !s.writes),
  ...pages.filter((s) => s.writes),
  ...workloads,
];
