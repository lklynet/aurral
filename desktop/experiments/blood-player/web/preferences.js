(() => {
  const { register } = globalThis.AurralClient;
  const count = (n, label) => n + " " + label + (n === 1 ? "" : "s");
  const encode = encodeURIComponent;
  const blocked = (f) =>
    f.action === "block_artist" ||
    (f.action === "less_like_this" && f.sourceContext === "dont_recommend");
  const providers = { listenbrainz: "ListenBrainz", koito: "Koito" };
  const media = { navidrome: "Navidrome", plex: "Plex", jellyfin: "Jellyfin" };
  const details = "/users/me/listening-history";
  const scrobbling = "/scrobbling/status";
  async function blocklist(p) {
    const { group, info, button, request, cache, input } = p;
    const [{ tags }, { feedback }] = await Promise.all([
      request("/discover/blocked-tags"),
      request("/discover/feedback"),
    ]);
    group("Block an artist or genre");
    input("Artist or genre", "query", cache.get("blockedSearch") || "");
    button("", "Search", async ({ fields }) => {
      const q = fields.query?.trim();
      if (!q || q.length < 2) throw Error("Enter at least two characters.");
      const data = await request("/search/unified?limit=8&q=" + encode(q));
      cache.set("blockedSearch", q);
      cache.set("matches", data.artists || []);
    });
    const reset = () => {
      cache.delete("matches");
      cache.delete("blockedSearch");
    };
    const query = cache.get("blockedSearch");
    if (query) {
      for (const a of cache.get("matches") || [])
        button(
          a.name,
          "Block artist",
          async () => {
            await request("/discover/feedback", "POST", {
              artistId: a.id,
              artistName: a.name,
              action: "block_artist",
              sourceContext: "blocklist",
            });
            reset();
          },
          a.disambiguation || "Artist",
        );
      button(
        query,
        "Block genre",
        async () => {
          await request("/discover/blocked-tags", "POST", { tag: query });
          reset();
        },
        "Genre",
      );
      button("", "Cancel", reset);
    }
    const artists = feedback.filter(blocked);
    group("Artists");
    if (!artists.length) info("No blocked artists");
    for (const a of artists)
      button(
        a.artistName,
        "Unblock",
        async () => {
          await request("/discover/feedback/" + encode(a.id), "DELETE");
        },
        a.action === "less_like_this" ? "Hidden from Discover" : "",
      );
    group("Genres");
    if (!tags.length) info("No blocked genres");
    for (const tag of tags)
      button(tag, "Unblock", async () => {
        await request("/discover/blocked-tags?tag=" + encode(tag), "DELETE");
      });
    return "Blocklist";
  }
  async function services(p, id) {
    const { group, request, button, input, host } = p;
    const title = providers[id];
    const [account, services] = await Promise.all([request(details), request(scrobbling)]);
    const status = services[id],
      listen = id === "listenbrainz";
    group(listen ? "ListenBrainz profile" : "Listening history");
    input(
      listen ? "ListenBrainz username" : "Koito URL",
      id,
      account[id] || "",
      listen ? "Use your top artists to shape recommendations." : "",
    );
    button("", "Save", async ({ fields }) => {
      await request(details, "PATCH", { [id]: fields[id]?.trim() || null });
      return { notice: "Listening history saved." };
    });
    const endpoint = "/scrobbling/" + id + "/link";
    group("Share plays");
    if (status.connected) {
      button(
        status.displayName || title,
        "Disconnect",
        async () => {
          await request(endpoint, "DELETE");
        },
        status.baseUrl || "Sharing plays",
        "Disconnect " + title + "?",
      );
    }
    if (listen) input("Server URL", "url", status.baseUrl || "", "Leave blank for ListenBrainz.");
    button(
      status.connected ? "Update connection" : "Connect " + title,
      status.connected ? "Update" : "Connect",
      async ({ fields }) => {
        const credentials = await host.secure(
          title,
          [{ name: "token", label: listen ? "User token" : "API key" }],
          "Connect",
        );
        if (!credentials) return;
        const token = credentials.token.trim();
        if (!token) throw Error("Enter a token.");
        if (!listen && fields.koito?.trim() && fields.koito.trim() !== account.koito)
          await request(details, "PATCH", { koito: fields.koito.trim() });
        await request(
          endpoint,
          "PUT",
          listen ? { token, url: fields.url?.trim() || "" } : { token },
        );
      },
      "Send new plays to " + title + ".",
    );
    return title;
  }
  async function historyServer(p, id) {
    const { request, group, input, button, cache, host, user } = p;
    const data = await request("/history-servers");
    const server = data.servers.find((s) => s.provider === id);
    const provider = media[id],
      path = "/history-servers/" + id;
    const config = data.configured[id];
    const admin = user.role === "admin";
    if (admin && id !== "plex") {
      group("Server");
      input("Server URL", "url", config?.url || "");
      button("", "Save server", async ({ fields }) => {
        await request(path + "/server", "PUT", { url: fields.url.trim() });
      });
      if (config?.url)
        button(
          "",
          "Remove server",
          async () => {
            await request(path + "/server", "DELETE");
          },
          "",
          "Remove the shared " + provider + " server?",
        );
    }
    group(provider);
    if (server) {
      button(
        server.username || provider,
        "Sync now",
        async () => {
          await request(path + "/sync", "POST");
          return { notice: "Sync started." };
        },
        count(server.plays, "play") + " imported",
      );
      button(
        "",
        "Disconnect",
        async () => {
          await request(path, "DELETE");
        },
        "",
        "Disconnect " + provider + "?",
      );
    } else if (id === "plex") {
      input("Server URL", "url", "", "Optional");
      if (!cache.has("plex")) {
        button("", "Sign in with Plex", async () => {
          const { id, authUrl } = await request("/plex/sign-in", "POST");
          cache.set("plex", id);
          host.open(authUrl);
        });
      } else {
        button("", "Check sign-in", async ({ fields }) => {
          const { done } = await request("/plex/sign-in/" + encode(cache.get("plex")), "POST", {
            serverUrl: fields.url.trim() || undefined,
          });
          if (done) cache.delete("plex");
          return { notice: done ? "Connected." : "Waiting for sign-in." };
        });
        button("", "Cancel", () => {
          cache.delete("plex");
        });
      }
    } else if (config?.configured || admin) {
      input("Username", "username");
      button("", "Connect", async ({ fields }) => {
        const auth = await host.secure(
          provider,
          [{ name: "secret", label: id === "jellyfin" ? "API key" : "Password" }],
          "Connect",
        );
        if (auth)
          await request(path, "PUT", {
            username: fields.username.trim(),
            url: fields.url?.trim() || undefined,
            secret: auth.secret,
          });
      });
    } else p.info("Server not configured");
    return provider;
  }
  async function history(p) {
    const { group, request, link, user } = p;
    const [{ summary }, sources, data] = await Promise.all([
      request("/discover/spotify-import"),
      request(details),
      request("/history-servers"),
    ]);
    p.cache.set(
      "historyServers",
      Object.keys(media).filter(
        (id) =>
          id === "plex" ||
          user.role === "admin" ||
          data.configured[id]?.configured ||
          data.servers.some((s) => s.provider === id),
      ),
    );
    group("From a file");
    link(
      "Spotify or YouTube Music",
      "listening/history/spotify",
      "",
      summary ? count(summary.plays, "play") + " imported" : "Import a ZIP or JSON file.",
    );
    group("From a service");
    for (const [id, name] of Object.entries(providers))
      link(name, "listening/history/" + id, sources[id] ? "History" : "Not set up");
    group("Media servers");
    for (const [id, name] of Object.entries(media)) {
      const existing = data.servers.find((s) => s.provider === id);
      if (id !== "plex" && !existing && user.role !== "admin" && !data.configured[id]?.configured)
        continue;
      link(
        name,
        "listening/history/" + id,
        existing?.lastError ? "Sync failed" : existing ? "History" : "Not set up",
      );
    }
    return "Bring your own history";
  }
  async function importFile(p) {
    const path = "/discover/spotify-import";
    const { summary } = await p.request(path);
    p.group("Spotify or YouTube Music");
    p.button(
      "ZIP or JSON file",
      "Choose files",
      async () => {
        const artists = await p.host.importHistory();
        if (!artists) return;
        if (!artists.length)
          throw Error("No listening history in those files. Takeout exports need to be JSON.");
        await p.request(path, "PUT", { artists });
        return { notice: "History imported. Your recommendations are rebuilding." };
      },
      "Your files stay on this device. Only artist totals go to your server.",
    );
    if (summary)
      p.button(
        count(summary.plays, "play") + " imported",
        "Remove history",
        async () => {
          await p.request(path, "DELETE");
        },
        "",
        "Remove your imported listening history?",
      );
    p.button("Spotify", "Request data", () => {
      p.host.open("https://www.spotify.com/account/privacy/");
    });
    p.button("YouTube Music", "Google Takeout", () => {
      p.host.open("https://takeout.google.com/");
    });
    return "Import a file";
  }
  register("listening", async (p) => {
    const { group, link, button, toggle, request, item } = p;
    if (item === "blocklist") return blocklist(p);
    if (item === "history") return history(p);
    if (item === "history/spotify") return importFile(p);
    const id = item.split("/").at(-1);
    if (Object.hasOwn(providers, id)) return services(p, id);
    if (Object.hasOwn(media, id)) return historyServer(p, id);
    if (item === "scrobbling") {
      const status = await request(scrobbling);
      group("Send new plays");
      for (const [id, name] of Object.entries(providers))
        link(name, "listening/scrobbling/" + id, status[id].connected ? "On" : "Off");
      return "Scrobbling";
    }
    const [status, { tags }, { feedback }, sources, { summary }] = await Promise.all([
      request(scrobbling),
      request("/discover/blocked-tags"),
      request("/discover/feedback"),
      request(details),
      request("/discover/spotify-import"),
    ]);
    const artists = feedback.filter(blocked);
    group("Playback");
    toggle(
      "Volume leveling",
      "Keep songs at a similar volume.",
      p.host.leveling !== false,
      (value) => {
        p.host.leveling = value;
      },
    );
    group("Recommendations");
    link(
      "ListenBrainz",
      "listening/listenbrainz",
      status.listenbrainz.connected ? "Sharing plays" : "",
      sources.listenbrainz ? "@" + sources.listenbrainz : "Discover music and share plays.",
    );
    link(
      "Blocklist",
      "listening/blocklist",
      [
        artists.length ? count(artists.length, "artist") : "",
        tags.length ? count(tags.length, "genre") : "",
      ]
        .filter(Boolean)
        .join(", ") || "Nothing blocked",
      "Artists and genres hidden from Discover.",
    );
    group("Listening history");
    link(
      "Bring your own history",
      "listening/history",
      "",
      [
        summary?.plays ? count(summary.plays, "play") + " imported" : "",
        ...Object.entries(providers)
          .filter(([id]) => sources[id])
          .map(([, name]) => name),
      ]
        .filter(Boolean)
        .join(" · ") || "Spotify, YouTube Music and more",
    );
    link(
      "Scrobbling",
      "listening/scrobbling",
      Object.values(status).some((s) => s.connected) ? "On" : "Off",
      "Send new plays to another service.",
    );
    button(
      "Recommendations",
      "Reset",
      async () => {
        await request("/discover/feedback/reset", "POST");
      },
      "",
      "Reset your recommendations?",
    );
    return "Listening";
  });
})();
