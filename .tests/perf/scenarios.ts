export type PerfContext = {
  artistId: number;
  albumId: number;
  trackId: number;
  lastAlbumPage: number;
  playlistId: string;
  missingTrackJobId: string;
  editPlaylist: { id: string; songIds: string[][] };
  albumCoverUrls: string[];
  customArtworkUrl: string;
  cachedProxyImageUrl: string;
};

const library = (params: Record<string, string | number | boolean>) =>
  `/api/library?${new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)]))}`;

export type Scenario = {
  name: string;
  random?: true;
  writes?: true;
  activeJobs?: number;
  finishedUnicodeJobs?: number;
  listenBrainz?: true;
  method?: "POST" | "HEAD";
  json?: object | ((context: PerfContext) => object);
  expectedStatus?: number;
  requests: (context: PerfContext) => string[];
};

export const DISCOVER_ARTIST = "90000000-0000-4000-8000-000000000001";
export const PERF_LABEL = "90000000-0000-4000-8000-000000000020";
const DISCOVER_ALBUM = "90000000-0000-4000-8000-000000000002";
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

let playlistEdits = 0;

export const scenarios: Scenario[] = [
  { name: "app shell", requests: () => ["/api/health/bootstrap", "/api/auth/me"] },
  {
    name: "library home",
    random: true,
    requests: () => ["/api/library/home?compact=true"],
  },
  {
    name: "library albums",
    requests: () => [library({ kind: "albums", page: 1, pageSize: 100, sort: "name" })],
  },
  {
    name: "library albums, last page",
    requests: ({ lastAlbumPage }) => [
      library({ kind: "albums", page: lastAlbumPage, pageSize: 100, sort: "name" }),
    ],
  },
  {
    name: "library albums, recently added",
    requests: () => [library({ kind: "albums", page: 1, pageSize: 100, sort: "newest" })],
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
    requests: () => [
      library({ kind: "tracks", page: 1, pageSize: 100, sort: "name", availableOnly: true }),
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
    activeJobs: 20_000,
    requests: () => ["/api/library/downloads/state"],
  },
  {
    name: "scoped track download state, 20,000 jobs",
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
    requests: () => [`/api/artists/release-group/${DISCOVER_ALBUM}/tracks`],
  },
  {
    name: "discover album editions",
    requests: () => [`/api/artists/release-group/${DISCOVER_ALBUM}/editions`],
  },
  { name: "discover search", requests: () => ["/api/search?q=perf&scope=artist"] },
  { name: "unified search", requests: () => ["/api/search/unified?q=perf"] },
  { name: "similar artists", requests: () => [`/api/artists/${SIMILAR_ARTIST}/similar`] },
  { name: "playlists", requests: () => ["/api/playlists/status"] },
  {
    name: "playlist tracks",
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
    requests: () => ["/api/requests/groups", "/api/requests/items?view=search&q=track"],
  },
  {
    name: "activity management",
    requests: () => [
      "/api/requests/controls",
      "/api/playlists/wanted/page?view=missing",
      "/api/playlists/wanted/page?view=upgrades",
    ],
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
    requests: ({ editPlaylist }) => {
      const songIds = editPlaylist.songIds[playlistEdits++];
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
    requests: () => ["/api/discover/playlists/listenbrainz", "/api/discover/music-neighbor"],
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
];
