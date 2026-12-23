// Pure transforms used by the browser and by JavaScriptCore on macOS.
// Do not depend on fetch, the DOM or Node here.
(() => {
  const encode = encodeURIComponent;
  const covers = new Map();
  const playlists = new Map();
  const portraits = new Map();
  function portrait(key) {
    if (!portraits.has(key)) portraits.set(key, 1600000000 + portraits.size);
    const id = portraits.get(key);
    covers.set(id, key);
    return id;
  }
  const assetSlots = new Map();
  function imageId(path) {
    if (
      !/^\/api\/(?:artists|library|playlists|hub-link|plugins|discover|images)\//.test(path) ||
      /(?:\\|\.\.)/.test(path)
    )
      return 0;
    if (!assetSlots.has(path)) assetSlots.set(path, 1700000000 + assetSlots.size);
    const id = assetSlots.get(path);
    covers.set(id, path.slice(4));
    return id;
  }
  function friendRow(person) {
    const track = person.nowPlaying || person.lastPlayed;
    const path = track?.artworkUrl;
    let art = 0;
    if (path?.startsWith("/api/hub-link/friends/art?")) {
      if (!assetSlots.has(path)) assetSlots.set(path, 1700000000 + assetSlots.size);
      art = assetSlots.get(path);
      covers.set(art, path.slice(4));
    }
    const name = person.username || person.handle;
    const age = Math.max(0, Date.now() - (person.lastPlayedAt || track?.at));
    const summary = [track?.title, track?.artist].filter(Boolean).join(" · ");
    const when = person.nowPlaying ? "Listening now" : ago(age);
    return card(name, summary, when, "person", name, art);
  }
  function ago(ms) {
    if (!Number.isFinite(ms)) return "";
    let [unit, length] = ["minute", 60000];
    if (ms >= 86400000) [unit, length] = ["day", 86400000];
    else if (ms >= 3600000) [unit, length] = ["hour", 3600000];
    const count = Math.floor(ms / length);
    return count ? count + " " + unit + (count === 1 ? "" : "s") + " ago" : "Just now";
  }
  function art(id) {
    if (id >= 1700000000) return covers.get(id);
    if (id >= 1600000000) return "/artists/" + encode(covers.get(id)) + "/image?w=200";
    if (id >= 1500000000) return "/playlists/artwork/" + encode(covers.get(id));
    return id >= 1000000000
      ? "/library/artists/" + (id - 1000000000) + "/cover"
      : "/library/albums/" + id + "/cover";
  }
  const sorts = ["name", "artist", "newest", "played", "plays", "released"];
  const kinds = {
    tracks: "tracks",
    favorites: "favorites",
    album: "tracks",
    genre: "tracks",
    lookup: "tracks",
    artists: "artists",
    albums: "albums",
    artist: "albums",
    genres: "genres",
  };
  const endpoints = {
    overview: "/library/home",
    added: "/library?kind=albums&page=1&pageSize=20&sort=newest&source=all&compact=true",
    picks: "/discover/playlists/explore",
    friends: "/hub-link/friends",
    tasks: "/settings/tasks",
    workers: "/settings/tasks",
    blocked: "/discover/blocked-tags",
    discover: "/discover/home",
    recent: "/discover/home",
    popular: "/discover/home",
    releases: "/discover/home",
    trending: "/discover/trending",
    charts: "/discover/trending",
    chartalbums: "/discover/trending",
    chartgenres: "/discover/trending",
    browse: "/discover/playlists",
    sidebar: "/playlists/status",
    playlists: "/playlists/status",
    flows: "/playlists/status",
    templates: "/playlists/flow-templates",
    account: "/health/bootstrap",
    sessions: "/auth/sessions",
    plugins: "/plugins/personal",
    people: "/people",
    localPeople: "/people",
    hubFriends: "/hub-link/friends",
    activity: "/requests/overview",
    wrapped: "/wrapped?timeZone=UTC",
    shows: "/discover/nearby-shows",
  };
  function request([route, page, sort, desc, id, ...words]) {
    const q = encode(words.join(" "));
    if (route === "plugin" || route === "welcome") return null;
    if (route === "random") return shuffled(id, sort, desc, words);
    if (route === "radio") return { path: "/library/radio", body: { trackIds: [id], limit: 50 } };
    if (route === "mix") {
      const [from, to] = id.split(",").map(Number);
      return { path: "/library/bridge", body: { from, to } };
    }
    if (route === "bridge") return q ? "/library/bridge?q=" + q : null;
    if (route === "search")
      return words.join(" ").trim().length > 1 ? "/search/unified?limit=25&q=" + q : null;
    if (Object.hasOwn(kinds, route)) return libraryPath(route, page, sort, desc, encode(id), q);
    return otherPage(route, page, id, q);
  }
  function shuffled(id, sort, desc, words) {
    return {
      path: "/library/tracks/queue",
      body: {
        kind: id === "albums" ? "albums" : "tracks",
        favorite: id === "favorites",
        shuffle: true,
        limit: 100,
        query: words[0] || "",
        source: "all",
        exclude: (words[1] || "").split(",").filter(Boolean).slice(-2000),
        sort: sorts[sort],
        direction: desc === "true" ? "desc" : "asc",
      },
    };
  }
  function libraryPath(route, page, sort, desc, key, q) {
    if (route === "favorites")
      return (
        "/library/favorites/page?type=" +
        (key || "all") +
        "&page=" +
        page +
        "&pageSize=100&direction=" +
        (desc === "true" ? "desc" : "asc")
      );
    const kind = kinds[route];
    const filter =
      {
        album: "&albumId=" + key,
        artist: "&artistId=" + key,
        genre: "&genre=" + key,
      }[route] || "";
    const order =
      route === "album"
        ? ""
        : "&sort=" + sorts[sort] + "&direction=" + (desc === "true" ? "desc" : "asc");
    return (
      "/library?compact=true&kind=" +
      kind +
      "&pageSize=100&page=" +
      page +
      order +
      "&source=all&query=" +
      q +
      filter
    );
  }
  function otherPage(route, page, id, q) {
    const key = encode(id);
    const detail = {
      person: "/people/",
      catalog: "/artists/",
      label: "/labels/",
      chartgenre: "/discover/trending/genres/",
      playlist: "/playlists/jobs/",
    };
    if (Object.hasOwn(detail, route)) return detail[route] + key;
    if (route === "suggestions")
      return (
        "/playlists/static-playlists/" +
        key +
        "/recommendations?refresh=" +
        (page === "2" ? "1" : "0")
      );
    if (route === "lyrics") {
      const keys = ["artist", "title", "album", "durationMs", "libraryAlbumId", "libraryTrackId"];
      return (
        "/lyrics?" +
        id
          .split("\n")
          .map((v, i) => keys[i] + "=" + encode(v))
          .join("&")
      );
    }
    if (route === "history") return "/play-events?limit=100&offset=" + (page - 1) * 100;
    if (route === "release") return "/artists/release-group/" + key + "/tracks";
    if (route === "collection") return "/discover/playlists/" + id.split("/").map(encode).join("/");
    if (route === "shows" && q) return "/discover/nearby-shows?zip=" + q;
    if (!Object.hasOwn(endpoints, route)) throw Error("Unknown page");
    return endpoints[route];
  }
  function card(title, artist, record, target = "", key = "", art = 0) {
    return [0, art, 0, title, artist, record, 0, "", target, key, ""];
  }
  function album(a) {
    const fraction =
      a.availableTrackCount < a.trackCount
        ? "  ·  " + a.availableTrackCount + "/" + a.trackCount + " tracks"
        : "";
    const row = card(
      a.title,
      a.albumArtist + fraction,
      a.releaseDate,
      "album",
      a.releaseGroupMbid || a.id,
      a.id,
    );
    row[0] = a.artistId || 0;
    row[6] = Number(Boolean(a.userFavorite));
    row[7] = a.identityKey ? "album:" + a.identityKey : "";
    return row;
  }
  function artist(a) {
    const row = card(
      a.name || a.artistName,
      a.albumCount ? a.albumCount + " albums" : "Artist",
      a.trackCount ? a.trackCount + " tracks" : "",
      "artist",
      a.id,
      1000000000 + Number(a.id),
    );
    row[6] = Number(Boolean(a.userFavorite));
    row[7] = a.identityKey ? "artist:" + a.identityKey : "";
    return row;
  }
  function recommendation(a) {
    return card(
      a.name,
      a.tags?.slice(0, 3).join(" · ") || "Artist",
      a.matchPercent ? a.matchPercent + "% match" : "",
      "catalog",
      a.navigateTo || a.id,
    );
  }
  function collection(p) {
    return card(
      p.name,
      p.description || p.curator,
      p.trackCount + " tracks",
      "collection",
      p.provider + "/" + p.id,
    );
  }
  function track(t, albums) {
    const f = t.files.find((file) => file.available);
    const id = f?.albumId ?? t.albums[0]?.albumId ?? 0;
    return [
      t.id,
      id,
      f?.durationMs ?? 0,
      t.title,
      t.artistName,
      albums.get(id),
      Number(t.userFavorite),
      t.identityKey ? "song:" + t.identityKey : "",
      "",
      t.monitored ? "monitored" : "",
      f ? "/library/stream/" + id + "/" + t.id : "",
    ];
  }
  function preview(t, index) {
    const owned = t.owned || {};
    const path = t.streamPath || owned.streamPath || t.preview_url?.replace(/^\/api\//, "/") || "";
    const id = path.match(/^\/library\/stream\/(\d+)\/(\d+)/);
    return [
      id?.[2] || 2000000000 + index,
      id?.[1] || 0,
      ...previewInfo(t, owned),
      0,
      "",
      "",
      "",
      path,
    ];
  }
  function previewInfo(t, owned) {
    const artist = t.artistName || t.artist || t.credits?.[0]?.name;
    return [
      owned.durationMs || t.durationMs || t.length || 0,
      t.title || t.trackName,
      artist,
      owned.album || t.album || t.albumName || "Preview",
    ];
  }
  function playlistArt(id) {
    if (!playlists.has(id)) playlists.set(id, 1500000000 + playlists.size);
    const slot = playlists.get(id);
    covers.set(slot, id);
    return slot;
  }
  function playlistSummary(p) {
    const count = p.trackCount ?? p.tracks?.length ?? 0;
    const tracks = count + (count === 1 ? " track" : " tracks");
    return card(
      p.name,
      [p.ownerUsername, tracks].filter(Boolean).join(" · "),
      p.ownerUsername,
      "playlist",
      p.id,
      playlistArt(p.id),
    );
  }
  function playlistsPage(data, sort, desc) {
    const list = data.staticPlaylists.slice();
    if (sort === "1") list.sort((a, b) => a.name.localeCompare(b.name));
    else list.sort((a, b) => a.createdAt - b.createdAt);
    if (desc === "true") list.reverse();
    return list.map(playlistSummary);
  }
  function flowTemplate(t) {
    const path = t.artworkUrl;
    let slot = 0;
    if (path?.startsWith("/api/playlists/flow-templates/")) {
      if (!assetSlots.has(path)) assetSlots.set(path, 1700000000 + assetSlots.size);
      slot = assetSlots.get(path);
      covers.set(slot, path.slice(4));
    }
    return card(
      t.name,
      t.description,
      t.available ? "" : "Unavailable",
      "",
      t.available ? t.id : "",
      slot,
    );
  }
  function playlistTrack(t, index) {
    return [
      t.libraryTrackId || 3000000000 + index,
      t.libraryAlbumId || 0,
      t.durationMs || 0,
      t.title || t.trackName || t.track,
      t.artistName || t.artist,
      t.albumName || t.album,
      0,
      "",
      "",
      "",
      t.libraryTrackId && t.libraryAlbumId
        ? "/library/stream/" + t.libraryAlbumId + "/" + t.libraryTrackId
        : "/playlists/stream/" + encode(t.id),
      t.id,
      t.releaseYear,
      t.addedAt
        ? new Date(t.addedAt).toLocaleDateString("en-US", {
            month: "short",
            day: "numeric",
            year: "numeric",
          })
        : "",
    ];
  }
  function wrapped(s) {
    if (!s) return [];
    return [
      card(s.year + " in music", s.minutes + " minutes listened", s.totalPlays + " plays"),
      card(s.uniqueArtists + " artists", s.uniqueAlbums + " albums", s.uniqueSongs + " songs"),
      ...s.topArtists.map((a) =>
        card(a.name, a.album, a.plays + " plays", a.mbid ? "catalog" : "lookup", a.mbid || a.name),
      ),
    ];
  }
  function activity(data) {
    return ["groups", "review", "recent"].flatMap((k) =>
      data[k].items.map((a) =>
        card(
          a.title || a.name || a.albumTitle || a.artistName,
          a.artistName || a.artist || k,
          a.status || k,
        ),
      ),
    );
  }
  function search(d) {
    if (!d) return [];
    return [
      ...d.artists.map((a) => card(a.name, "Artist", a.disambiguation, "catalog", a.id)),
      ...d.labels.map((a) => card(a.name, "Record label", a.labelType, "label", a.id)),
      ...d.albums.map((a) =>
        card(
          a.title,
          a.artistName,
          "Album",
          a.libraryId ? "album" : "release",
          a.libraryId || a.id,
          a.libraryId || 0,
        ),
      ),
      ...d.tracks.map((t) =>
        card(
          t.title,
          t.artistName,
          t.albumTitle,
          t.streamPath ? "lookup" : "release",
          t.streamPath ? t.title : t.albumMbid,
          t.libraryAlbumId || 0,
        ),
      ),
    ];
  }
  function section(title, rows, route = "albums", key = "") {
    if (!rows.length) return [];
    const header = card(title, route, key, "section");
    header[0] = rows.length;
    return [header, ...rows];
  }
  function overview(d) {
    const albums = new Map(d.albums.map((a) => [a.id, a]));
    const rails = {
      played: "Recently played",
      newest: "Recently added",
      plays: "Most played",
      released: "Recently released",
      random: "Rediscover",
    };
    return Object.entries(rails).flatMap(([key, title]) =>
      section(
        title,
        d.rails[key]
          .map((id) => albums.get(id))
          .filter(Boolean)
          .map(album),
        "albums",
        key,
      ),
    );
  }
  function capitalized(s) {
    return s.replace(/(^| )\w/g, (c) => c.toUpperCase());
  }
  function discovery(d, query) {
    const genres = d.discover.topGenres;
    const artists = d.discover.recommendations;
    const tags = genres.filter((g) => artists.some((a) => a.tags?.includes(g))).slice(0, 12);
    const filters = tags.map((g) => card(capitalized(g), "", "", "filter", g));
    if (query) filters.unshift(card("All", "", "", "filter", ""));
    const picks = artists
      .filter((a) => !query || a.tags?.includes(query))
      .slice(0, 30)
      .map((a) => {
        const genre = a.matchedTags?.[0] || a.tags?.[0] || "";
        const row = card(
          a.name,
          capitalized(genre),
          "",
          "catalog",
          a.navigateTo || a.id,
          portrait(a.id),
        );
        row[6] = Number(Boolean(d.libraryLookup[a.id]));
        return row;
      });
    return [
      ...section(
        query ? capitalized(query) : "Recommended artists",
        picks.slice(0, 10),
        "artists",
        "recommended",
      ),
      ...filters,
      ...section("More artists for you", picks.slice(10, 20), "artists", "more"),
      ...section("Keep exploring", picks.slice(20, 30), "artists", "explore"),
    ];
  }
  function favoriteEntry(entry, maps) {
    if (entry.kind !== "catalog") return maps[entry.kind].get(entry.id);
    const item = entry.item;
    if (item.kind === "playlist") return collection(item);
    return item.kind === "album"
      ? card(item.name, item.artistName, "Album", "release", item.id)
      : card(item.name, "Artist", "", "catalog", item.id, portrait(item.id));
  }
  function favorites(data) {
    const maps = { artists: new Map(), albums: new Map(), tracks: new Map() };
    for (const page of data.pages) {
      const albums = new Map(page.albums.map((a) => [a.id, a.title]));
      for (const a of page.artists) maps.artists.set(a.id, artist(a));
      for (const a of page.albums) maps.albums.set(a.id, album(a));
      for (const t of page.tracks) maps.tracks.set(t.id, track(t, albums));
    }
    return data.entries.map((entry) => favoriteEntry(entry, maps)).filter(Boolean);
  }
  const pages = {
    favorites,
    search,
    tracks: (d) => {
      const albums = new Map(d.albums.map((a) => [a.id, a.title]));
      const artists = new Map(d.albums.map((a) => [a.id, a.artistId]));
      return d.tracks.map((t) => {
        const row = track(t, albums);
        const artistId = artists.get(row[1]);
        if (artistId) {
          row[8] = "artist";
          row[9] = String(artistId);
          if (t.monitored) row[6] += 2;
        }
        return row;
      });
    },
    albums: (d) => d.albums.map(album),
    added: (d) => d.albums.map(album),
    artists: (d) => d.artists.map(artist),
    genres: (d) =>
      d.items.map((g) => {
        const row = card(g.name, String(g.albums), String(g.tracks), "genre", g.name);
        row[0] = g.artists;
        return row;
      }),
    overview,
    picks: (d) => d.songs.map((x, i) => preview(x.track, i)),
    discover: discovery,
    recent: (d) => d.recentlyAdded.map(artist),
    popular: (d) => d.discover.globalTop.map(recommendation),
    releases: (d) =>
      d.recentReleases.map((a) =>
        card(a.title, a.artistName, a.releaseDate, "release", a.releaseGroupMbid),
      ),
    catalog: (d) =>
      d["release-groups"].map((a) =>
        card(a.title, a["primary-type"], a["first-release-date"], "release", a.id),
      ),
    release: (d) => d.map(preview),
    trending: (d) => d.songs.items.map(preview),
    label: (d) =>
      d.releases.map((a) => card(a.title, a.artistName, a.releaseDate, "release", a.id)),
    chartalbums: (d) =>
      d.albums.map((a) =>
        card(a.name, a.artistName, a.genre, a.mbid ? "release" : "lookup", a.mbid || a.name),
      ),
    chartgenres: (d) =>
      d.genres.map((g) => card(g.name, g.artists.join(", "), "", "chartgenre", g.id)),
    chartgenre: (d) => d.items.map(preview),
    charts: (d) =>
      d.artists.map((a) =>
        card(
          a.name,
          "Trending artist",
          a.position,
          a.mbid ? "catalog" : "lookup",
          a.mbid || a.name,
        ),
      ),
    browse: (d) => [...d.forYou, ...d.categories.flatMap((c) => c.playlists)].map(collection),
    collection: (d) => d.tracks.map(preview),
    history: (d) => d.events.map((e) => card(e.title, e.artist, e.album, "lookup", e.title)),
    random: (d) => d.tracks.map(preview),
    sidebar: (d) => d.staticPlaylists.map(playlistSummary),
    suggestions: (d) => d.tracks.map(preview),
    flows: (d) =>
      d.flows.map((f) =>
        card(
          f.name,
          f.description,
          f.enabled ? "Enabled" : "Paused",
          "playlist",
          f.id,
          playlistArt(f.id),
        ),
      ),
    templates: (d) => d.templates.map(flowTemplate),
    playlist: (d) => d.map(playlistTrack),
    localPeople: (d) => d.people.map(friendRow),
    hubFriends: (d) =>
      d.state === "linked"
        ? d.friends.map(friendRow)
        : [card("Link aurral.org", " to add friends on other servers.", "", "account")],
    people: (d) =>
      d.people.map((p) =>
        card(
          p.username,
          p.nowPlaying?.title || p.lastPlayed?.title,
          p.nowPlaying ? "Listening now" : "Last played",
          "person",
          p.username,
        ),
      ),
    person: (d) => d.topPlays.tracks.map(preview),
    friends: (d) =>
      d.state === "linked"
        ? d.friends.map((f) =>
            card(
              f.handle,
              f.nowPlaying?.title || f.lastPlayed?.title,
              f.nowPlaying ? "Listening now" : "",
            ),
          )
        : [card("Connect your Aurral account", "Friends require a linked account")],
    tasks: (d) => d.scheduled.map((t) => card(t.name, t.description, t.lastStatus || "Scheduled")),
    workers: (d) => d.workers.map((w) => card(w.queueLabel || w.name, w.description, w.status)),
    blocked: (d) => d.tags.map((t) => card(t, "Hidden from Discover", "", "", t)),
    bridge: (d) =>
      d.tracks.map((t) =>
        card(t.title, t.artist, t.album, "mix", t.libraryTrackId, t.libraryAlbumId),
      ),
    mix: (d) => d.tracks.map(preview),
    radio: (d) => d.tracks.map(preview),
    account: (d) => [
      card("Blocked genres", "Manage discovery preferences", "", "blocked"),
      card("Friends", "Community listening", "", "friends"),
      ...(d.user.role === "admin"
        ? [
            card("Scheduled tasks", "Server activity", "", "tasks"),
            card("Workers", "Background jobs", "", "workers"),
          ]
        : []),
      card(d.user.username, d.user.role, "Signed in"),
      card("Aurral", d.appVersion, "API " + d.api.version),
      card("Metadata", d.metadataConfigured ? "Connected" : "Disconnected"),
      card("Library", d.rootFolderConfigured ? "Configured" : "No folder"),
    ],
    sessions: (d) =>
      d.sessions.map((x) =>
        card(
          x.userAgent || "Unknown device",
          new Date(x.lastUsedAt).toLocaleDateString(),
          x.current ? "Current session" : "",
        ),
      ),
    plugins: (d) => d.plugins.map((p) => card(p.name || p.id, p.description, p.version)),
    lyrics: (d) =>
      (d.lyrics?.lines || []).map((line) => {
        const row = card(line.value, "", "", typeof line.start === "number" ? "seek" : "");
        row[2] = line.start || 0;
        return row;
      }),
    activity,
    wrapped: (d) => wrapped(d.summary),
    shows: (d) =>
      d.shows.map((a) =>
        card(
          a.artistName || a.name,
          a.venueName || a.venue,
          a.date,
          "lookup",
          a.artistName || a.name,
        ),
      ),
  };
  function field(v) {
    return String(v ?? "").replace(/[\t\r\n]/g, " ");
  }
  function layoutFor(kind) {
    if (kind === "overview" || kind === "discover") return "home";
    if (
      [
        "tracks",
        "radio",
        "random",
        "mix",
        "playlist",
        "trending",
        "chartgenre",
        "collection",
        "person",
        "release",
      ].includes(kind)
    )
      return "tracks";
    if (
      ["albums", "artists", "overview", "recent", "favorites", "playlists", "flows"].includes(kind)
    )
      return "grid";
    return "list";
  }
  function albumHeader(data, key, rows) {
    const album =
      data.albums.find((a) => [a.id, a.releaseGroupMbid, a.mbid].some((x) => String(x) === key)) ||
      data.albums[0];
    if (!album) return "";
    const date = album.releaseDate?.split("-") || [];
    const month = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ")[Number(date[1]) - 1];
    const released = month && date[2] ? month + " " + Number(date[2]) + ", " + date[0] : date[0];
    const minutes = Math.floor(rows.reduce((total, row) => total + Number(row[2]), 0) / 60000);
    const duration =
      minutes && data.total === rows.length
        ? (minutes >= 60 ? Math.floor(minutes / 60) + " hr " : "") + (minutes % 60) + " min"
        : "";
    const meta = [released, "Album", data.total + " tracks", duration].filter(Boolean).join(" · ");
    return (
      "\t" +
      [
        album.id,
        album.title,
        album.albumArtist,
        meta,
        album.identityKey,
        Number(album.userFavorite),
      ]
        .map(field)
        .join("\t")
    );
  }
  function rowsFor(route, kind, sort, desc, words, data, local) {
    let rows =
      route === "playlists" ? playlistsPage(data, sort, desc) : pages[kind](data, words.join(" "));
    const query = words.join(" ").trim().toLowerCase();
    if (local && query && !["shows", "search", "bridge", "random", "discover"].includes(route))
      rows = rows.filter((r) => r.slice(3, 6).join(" ").toLowerCase().includes(query));
    return rows;
  }
  function present([route, page, sort, desc, key, ...words], data) {
    const kind = kinds[route] || route;
    const layout = layoutFor(kind);
    const local = !kinds[route] && route !== "history";
    let rows = rowsFor(route, kind, sort, desc, words, data, local);
    let total = local ? rows.length : data.total;
    if (route === "random" && data.hasMore) total += 1;
    if (route === "history") total = (page - 1) * 100 + rows.length + Number(rows.length === 100);
    if (local && layout !== "home" && route !== "lyrics" && route !== "suggestions")
      rows = rows.slice((page - 1) * 100, page * 100);
    const header = route === "album" ? albumHeader(data, key, rows) : "";
    return [total + "\t" + layout + header, ...rows.map((row) => row.map(field).join("\t"))].join(
      "\n",
    );
  }
  function write(payload) {
    const [header, ...lines] = payload.split("\n");
    const [kind, name] = header.split("\t");
    if (kind === "listening" || kind === "played") {
      const [, trackId, albumId, title, artist, album, durationMs, streamPath] = header.split("\t");
      const body = { trackId, albumId, title, artist, album, durationMs };
      if (kind === "listening")
        return { path: "/play-events/now-playing", body: { ...body, streamPath } };
      return {
        path: "/play-events",
        body: { ...body, playedAt: Date.now(), source: "native-player" },
      };
    }
    if (!name?.trim()) throw Error("Name required");
    if (kind === "block") return { path: "/discover/blocked-tags", body: { tag: name } };
    if (kind === "unblock")
      return { path: "/discover/blocked-tags?tag=" + encode(name), method: "DELETE" };
    if (kind === "unlist")
      return {
        confirm: { path: "/playlists/jobs/" + encode(name), remove: header.split("\t")[2] },
        path:
          "/playlists/static-playlists/" +
          encode(name) +
          "/tracks/" +
          encode(header.split("\t")[2]),
        method: "DELETE",
      };
    if (kind === "customFlow") {
      const [, , source, size, day] = header.split("\t");
      return {
        path: "/playlists/flows",
        body: {
          name,
          autoDownload: false,
          mix: { [source]: Number(size) },
          size: Number(size),
          scheduleDays: [Number(day)],
          scheduleTime: "06:00",
        },
      };
    }
    if (kind === "flow")
      return { path: "/playlists/flows", body: { templateId: name, autoDownload: false } };
    return playlistWrite(kind, name, lines);
  }
  function playlistWrite(kind, name, lines) {
    if (kind === "reorder")
      return {
        path: "/playlists/static-playlists/" + encode(name) + "/track-order",
        method: "PUT",
        body: { jobIds: lines },
      };
    if (kind !== "playlist" && kind !== "append") throw Error("Unknown action");
    const tracks = lines.map((line) => {
      const [libraryAlbumId, libraryTrackId, artistName, trackName, albumName, durationMs] =
        line.split("\t");
      return { libraryAlbumId, libraryTrackId, artistName, trackName, albumName, durationMs };
    });
    if (kind === "append")
      return {
        confirm: {
          path: "/playlists/jobs/" + encode(name),
          add: tracks.map((t) => t.libraryTrackId),
        },
        path: "/playlists/static-playlists/" + encode(name) + "/tracks",
        body: { tracks },
      };
    return { path: "/playlists/static-playlists", body: { name, tracks, downloadMissing: false } };
  }
  function confirmed(change, jobs) {
    if (!Array.isArray(jobs)) return false;
    if (change.remove) return jobs.every((job) => job.id !== change.remove);
    const members = new Set(jobs.map((job) => String(job.libraryTrackId)));
    return change.add.every((id) => members.has(id));
  }
  globalThis.AurralPages = Object.freeze({
    request,
    present,
    write,
    art,
    confirmed,
    imageId,
    portrait,
  });
})();
