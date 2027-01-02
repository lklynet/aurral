import { appendFile, copyFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const same = (left, right) =>
  String(left ?? "").toLowerCase() === String(right ?? "").toLowerCase();

async function note(input, call, details = {}) {
  await appendFile(
    path.join(input.dataFolder, "calls.jsonl"),
    `${JSON.stringify({ call, at: Date.now(), ...details })}\n`,
  );
  if (input.settings.fail) throw new Error("Eden Fixture was told to fail");
}

const releases = async ({ world }) =>
  JSON.parse(await readFile(path.join(world, "manifest.json"), "utf8"));

const stateFile = (dataFolder) => path.join(dataFolder, "fixture-state.json");

async function readFixtureState(dataFolder) {
  try {
    return JSON.parse(await readFile(stateFile(dataFolder), "utf8"));
  } catch {
    return { favorites: {}, prefs: {}, albums: {} };
  }
}

async function writeFixtureState(dataFolder, next) {
  await writeFile(stateFile(dataFolder), JSON.stringify(next, null, 2));
}

const action = (target) => async (input) => {
  await note(input, `action:${target}`, {
    user: input.user,
    [target]: input[target] ?? input.tracks,
  });
  if (target === "artist") {
    const { name, mbid } = input.artist;
    return { message: name, links: [{ title: name, url: `https://eden.test/artists/${mbid}` }] };
  }
  if (target === "album") {
    const { id, title, artist, mbid } = input.album;
    if (id === null) return { message: `${title} by ${artist} isn't in the Library` };
    return { message: title, open: `https://eden.test/releases/${mbid}` };
  }
  return { message: `Eden Fixture noted the ${target}` };
};

const event = (name) => async (input) => {
  const { settings, libraryFolder, dataFolder, api, ...payload } = input;
  await note(input, `event:${name}`, payload);
};

export default {
  async test(input) {
    await note(input, "test");
    return { message: `${input.settings.greeting || "Hello"} from Eden` };
  },
  actions: {
    playlist: action("playlist"),
    album: action("album"),
    artist: action("artist"),
    track: action("track"),
    async note(input) {
      await note(input, "action:note", { user: input.user, input: input.input });
      return { message: `Eden Fixture noted "${input.input}"` };
    },
    async favorite(input) {
      if (input.placement) return { message: `Saved ${input.placement} pick ${input.itemId}` };
      const store = await readFixtureState(input.dataFolder);
      const key = `${input.user.id}:${input.page}`;
      store.favorites[key] = input.itemId || "recording-a";
      await writeFixtureState(input.dataFolder, store);
      await note(input, "action:favorite", {
        user: input.user,
        page: input.page,
        itemId: input.itemId,
      });
      return { message: "Favorite recording saved", refresh: "page" };
    },
    async savePreference(input) {
      const store = await readFixtureState(input.dataFolder);
      const key = `${input.user.id}:${input.page}`;
      store.prefs[key] = input.values?.edition || "studio";
      await writeFixtureState(input.dataFolder, store);
      await note(input, "action:savePreference", { user: input.user, values: input.values });
      return { message: `Preferred edition set to ${store.prefs[key]}`, refresh: "page" };
    },
    async saveMix(input) {
      if (!input.userApi) throw new Error("userAccess is not enabled");
      const name = `${input.user.username} Eden Mix`;
      const response = await fetch(`${input.userApi.url}/playlists/static-playlists`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Api-Key": input.userApi.key,
        },
        body: JSON.stringify({ name }),
      });
      if (!response.ok) throw new Error(`Create playlist answered ${response.status}`);
      const { playlistId } = await response.json();
      await note(input, "action:saveMix", { user: input.user, playlistId });
      return {
        message: `Created ${name}`,
        destination: { type: "playlist", playlistId },
        refresh: "playlists",
      };
    },
  },
  suggest: {
    async note(input) {
      await note(input, "suggest:note", { query: input.query });
      return [`${input.query} from Eden`, `${input.query} again`];
    },
  },
  events: {
    "playlist.created": event("playlist.created"),
    "playlist.changed": event("playlist.changed"),
    "playlist.removed": event("playlist.removed"),
    "album.added": event("album.added"),
    "track.played": event("track.played"),
    "download.finished": event("download.finished"),
    notification: event("notification"),
  },
  async albumGroups(input) {
    const tracks = input.album.tracks ?? [];
    if (tracks.length < 4) return null;
    const mid = Math.ceil(tracks.length / 2);
    const firstHalf = tracks.slice(0, mid);
    const secondHalf = tracks.slice(mid);
    const store = await readFixtureState(input.dataFolder);
    store.albums[String(input.album.id)] = {
      id: input.album.id,
      title: input.album.title,
      artist: input.album.artist || "Various",
      firstIds: firstHalf.map((t) => t.id),
      secondIds: secondHalf.map((t) => t.id),
    };
    await writeFixtureState(input.dataFolder, store);
    await note(input, "albumGroups", { albumId: input.album.id, count: tracks.length });
    return {
      tab: "By work",
      groups: [
        {
          label: input.album.artist || "Work I",
          title: `${input.album.title} (Suite I)`,
          page: `works/${input.album.id}`,
          tracks: firstHalf.map((track, idx) => ({
            trackId: track.id,
            number: `${idx + 1}`,
          })),
        },
        {
          label: input.album.artist || "Work II",
          title: `${input.album.title} (Suite II)`,
          tracks: secondHalf.map((track, idx) => ({
            trackId: track.id,
            number: `${idx + 1}`,
          })),
        },
      ],
    };
  },
  async page(input) {
    const store = await readFixtureState(input.dataFolder);
    await note(input, "page", { user: input.user, page: input.page });
    if (input.page === "home") {
      const noteText = input.userSettings?.note
        ? String(input.userSettings.note)
        : "No personal note yet";
      return {
        header: {
          title: "Eden Works",
          label: input.user.username,
          detail: noteText,
        },
        sections: [
          {
            type: "text",
            title: "Listener profile",
            items: [
              { label: "Signed in as", value: input.user.username },
              { label: "Personal note", value: noteText },
              { label: "Has personal token", value: input.userSettings?.token ? "Yes" : "No" },
            ],
          },
          {
            type: "links",
            title: "Featured catalogs",
            items: [
              {
                id: "eden-import-preview",
                title: "Eden Sampler Playlist",
                detail: "Preview before saving",
                destination: {
                  type: "playlistPreview",
                  url: "https://eden.test/playlists/sampler",
                },
              },
            ],
          },
        ],
      };
    }
    if (input.page.startsWith("works/")) {
      const albumId = input.page.slice("works/".length);
      const cached = store.albums[albumId];
      if (!cached) return null;
      const favKey = `${input.user.id}:${input.page}`;
      const favorite = store.favorites[favKey] || null;
      const edition = store.prefs[favKey] || "studio";
      return {
        header: {
          title: `${cached.title} (Suite I)`,
          label: cached.artist,
          detail: favorite ? `Favorite: ${favorite} · Edition: ${edition}` : `Edition: ${edition}`,
          trackIds: cached.firstIds,
        },
        sections: [
          {
            type: "recordings",
            title: "In your Library",
            items: [
              {
                id: "recording-a",
                title: `${cached.title} · Suite I`,
                detail: favorite === "recording-a" ? "Saved favorite" : "Complete in Library",
                trackIds: cached.firstIds,
                actions: [{ id: "favorite", label: "Save as favorite" }],
              },
              {
                id: "recording-b",
                title: `${cached.title} · Suite II (partial)`,
                detail: "Includes one unavailable movement",
                trackIds: [...cached.secondIds, 9999999],
                actions: [{ id: "favorite", label: "Save as favorite" }],
              },
            ],
          },
          {
            type: "form",
            title: "Work preference",
            actionId: "savePreference",
            submitLabel: "Save preference",
            fields: [
              {
                key: "edition",
                label: "Preferred edition",
                type: "select",
                required: true,
                options: [
                  { value: "studio", label: "Studio" },
                  { value: "live", label: "Live" },
                ],
              },
            ],
            values: { edition },
          },
        ],
      };
    }
    return null;
  },
  sections: {
    async artist(input) {
      await note(input, "sections:artist", { artist: input.artist.name });
      return {
        sections: [
          {
            type: "links",
            title: "Eden Works",
            items: [
              {
                id: "artist-home-link",
                actions: [{ id: "favorite", label: "Save artist pick" }],
                title: `Works & notes for ${input.artist.name}`,
                detail: "From Eden Fixture",
                destination: { type: "page", page: "home" },
              },
            ],
          },
        ],
      };
    },
    async album(input) {
      await note(input, "sections:album", { album: input.album.title });
      return {
        sections: [
          {
            type: "text",
            title: "Eden Program Notes",
            body: `Catalog notes for ${input.album.title}.`,
          },
        ],
      };
    },
    async playlist(input) {
      await note(input, "sections:playlist", { playlist: input.playlist.name });
      return {
        sections: [
          {
            type: "text",
            title: "Eden Playlist Notes",
            body: `${input.playlist.name} has ${input.playlist.tracks.length} tracks.`,
          },
        ],
      };
    },
    async discover(input) {
      await note(input, "sections:discover", { user: input.user.username });
      return {
        sections: [
          {
            type: "links",
            title: "From Eden Works",
            items: [
              {
                id: "discover-home",
                title: "Open Eden Works",
                detail: "Browse plugin home page",
                destination: { type: "page", page: "home" },
              },
            ],
          },
        ],
      };
    },
  },
  async search(input) {
    await note(input, "search:unified", { query: input.query });
    const q = String(input.query || "").trim();
    if (!q) return [];
    return [
      {
        type: "page",
        id: "search-home",
        title: `Eden Works: ${q}`,
        detail: "Plugin work catalog",
        page: "home",
      },
      {
        type: "playlist",
        id: "search-playlist",
        title: undefined,
        name: `Eden Sampler (${q})`,
        detail: "Importable playlist preview",
        trackCount: 12,
        url: "https://eden.test/playlists/sampler",
      },
      {
        type: "track",
        id: "search-track",
        title: `${q} (Rare B-Side)`,
        artist: "Eden Archive",
        album: "Lost Sessions",
        durationMs: 213400,
        mbid: "11111111-1111-4111-8111-111111111111",
        artistMbid: "22222222-2222-4222-8222-222222222222",
        albumMbid: "33333333-3333-4333-8333-333333333333",
      },
    ];
  },
  async scheduled(input) {
    const response = await fetch(`${input.api.url}/library/recent`, {
      headers: { "X-Api-Key": input.api.key },
    });
    await note(input, "scheduled", { aurralAnswered: response.status });
  },
  downloadSource: {
    async search(input) {
      await note(input, "search", { track: input.track, input: input.input });
      const found = (await releases(input.settings)).flatMap((release) =>
        same(release.artist, input.track.artist)
          ? release.files
              .filter((file) => same(file.title, input.track.title))
              .map((file) => ({
                id: `${release.id}/${file.name}`,
                title: file.title,
                artist: release.artist,
                album: release.album,
                format: "flac",
                data: { release: release.name, file: file.name },
              }))
          : [],
      );
      return found.slice(0, input.settings.limit || 50);
    },
    async download(input) {
      const { release, file } = input.result.data;
      await note(input, "download", { release, file });
      await copyFile(
        path.join(input.settings.world, "releases", release, file),
        path.join(input.directory, file),
      );
      return { path: file };
    },
    async searchAlbum(input) {
      await note(input, "searchAlbum", { album: input.album });
      return (await releases(input.settings))
        .filter(
          (release) =>
            same(release.artist, input.album.artist) && same(release.album, input.album.title),
        )
        .map((release) => ({
          id: release.id,
          title: release.album,
          artist: release.artist,
          year: Number(release.date.slice(0, 4)) || null,
          trackCount: release.files.length,
          format: "flac",
          data: { release: release.name },
        }));
    },
    async downloadAlbum(input) {
      const { release } = input.result.data;
      await note(input, "downloadAlbum", { release });
      const found = (await releases(input.settings)).find((entry) => entry.name === release);
      for (const file of found?.files ?? []) {
        await copyFile(
          path.join(input.settings.world, "releases", release, file.name),
          path.join(input.directory, file.name),
        );
      }
    },
  },
  importList: {
    async fetch(input) {
      await note(input, "importList", { url: input.url });
      const tracks = (await releases(input.settings)).slice(0, 4).flatMap((release) =>
        release.files.slice(0, 3).map((file) => ({
          artist: release.artist,
          title: file.title,
          album: release.album,
        })),
      );
      return { name: "Eden import", artworkUrl: null, tracks };
    },
  },
};
