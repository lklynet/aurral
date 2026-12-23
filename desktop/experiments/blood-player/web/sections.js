// Keep action payloads in the authenticated client. A view only knows the ids
// of its own callbacks, which expire when another page replaces it.
(() => {
  const { line, command } = globalThis.AurralClient;
  const api = (id) => "/plugins/" + encodeURIComponent(id);
  const address = (d, label) => {
    if (!d) return;
    if (d.type === "page") return ["plugin", d.pluginId + "/" + d.page, label];
    if (d.type === "album") return ["album", d.releaseGroupMbid || d.albumId, label];
    if (d.type === "artist") return [d.mbid ? "catalog" : "artist", d.mbid || d.artistId, label];
    if (d.type === "playlist") return ["playlist", d.playlistId, label];
  };
  function preview(d, title) {
    return async (p) => {
      if (!p.can("accessPlaylists")) throw Error("You don’t have access to playlists.");
      const source = { provider: d.provider, externalId: d.url };
      const data = await p.request("/playlists/import/preview", "POST", {
        ...source,
        previewLimit: 50,
      });
      const externalName = data.playlist.name || title;
      p.group(d.sourceLabel);
      p.input("Name", "name", externalName);
      p.input("Maximum tracks", "limit", "");
      const lists = await p.request("/plugins/import-lists");
      const sync = lists.importLists.some((x) => "plugin:" + x.pluginId === d.provider && x.sync);
      if (sync) p.check("Keep synced with " + d.sourceLabel, "sync", false);
      p.button("", "Save playlist", async ({ fields }) => {
        const name = fields.name.trim();
        if (!name) throw Error("Enter a playlist name.");
        const maxTracks = fields.limit ? Number(fields.limit) : undefined;
        if (maxTracks !== undefined && (!Number.isSafeInteger(maxTracks) || maxTracks < 1))
          throw Error("Enter a positive whole number.");
        const syncEnabled = sync && fields.sync === "true";
        const result = await p.request("/playlists/import", "POST", {
          ...source,
          name,
          externalName,
          maxTracks,
          syncEnabled,
          syncIntervalHours: syncEnabled ? 24 : 0,
        });
        if (result.playlistId) return { redirect: "playlist", key: result.playlistId, label: name };
        return {
          notice: result.alreadyAdded ? "Playlist is already in your Library" : "Playlist saved.",
        };
      });
      p.group("Tracks");
      for (const t of data.previewTracks) p.info(t.trackName, "", t.artistName);
      return externalName;
    };
  }
  function destination(ctx, d, title) {
    if (d?.type === "playlistPreview") return ctx.dialog(preview(d, title));
    if (d?.type === "url") {
      ctx.host.open(d.url);
      return line("notice", "Opened link.");
    }
    const target = address(d, title);
    return target ? line("redirect", ...target) : line("notice", "");
  }
  function result(ctx, reply) {
    if (reply.destination) return destination(ctx, reply.destination, reply.message || "Plugin");
    if (reply.links?.length) return ctx.dialog(links(reply));
    if (reply.url) {
      ctx.host.open(reply.url);
    }
    return line(reply.refresh ? "refresh" : "notice", reply.message || "Done.");
  }
  function links(reply) {
    return (p) => {
      p.group();
      for (const link of reply.links)
        p.button(link.label || link.title, "Open", () => {
          p.host.open(link.url);
          return { preserve: true };
        });
      return reply.title || reply.message || "Links";
    };
  }
  function run(ctx, action, target, values) {
    const endpoint = api(action.pluginId) + "/actions/" + encodeURIComponent(action.id);
    const send = (body) => ctx.request(endpoint, "POST", { ...target, ...body });
    if (action.input || action.fields?.length || action.confirm)
      return ctx.dialog((p) => {
        p.group();
        if (action.input) p.input(action.input.label, "text", "", action.input.placeholder);
        const data = action.fields?.length
          ? globalThis.AurralPluginFields(p, action.fields, {})
          : null;
        p.button(
          "",
          action.label,
          async ({ fields }) => {
            const payload = data ? await data(fields) : null;
            if (data && !payload) return { preserve: true };
            const reply = await send({
              input: fields.text,
              values: payload ? { ...values, ...payload.settings } : values,
            });
            if (reply.url) ctx.host.open(reply.url);
            if (reply.links?.length) return { modal: links(reply) };
            if (reply.destination?.type === "playlistPreview")
              return { modal: preview(reply.destination, reply.message) };
            if (reply.destination?.type === "url") ctx.host.open(reply.destination.url);
            const to = address(reply.destination, reply.message || "Plugin");
            return to ? { redirect: to[0], key: to[1], label: to[2] } : { notice: reply.message };
          },
          "",
          action.confirm?.message || action.confirm?.title || action.confirm || "",
        );
        return action.label;
      });
    return send({ values }).then((reply) => result(ctx, reply));
  }
  function target(action, base, item) {
    if (action.target === "track" && item.trackIds?.length) return { trackIds: item.trackIds };
    const d = item.destination;
    if (action.target === d?.type) {
      if (d.type === "album") return { albumId: d.albumId ?? d.releaseGroupMbid };
      if (d.type === "artist") return { artistId: d.artistId ?? d.mbid };
      if (d.type === "playlist") return { playlistId: d.playlistId };
    }
    return { ...base, itemId: item.id || undefined, payload: action.payload };
  }
  command("placements", async (ctx) => {
    ctx.cache.delete("placements");
    if (!ctx.has("pluginPages") && !ctx.has("pluginActions")) return "placements";
    const data = await ctx.request("/plugins/actions");
    ctx.cache.set("placements", data);
    const p = data.placements || {};
    return [
      line(
        "placements",
        data.albumGroups,
        p.search,
        ...["artist", "album", "playlist", "discover"].map((k) => !!p.sections?.[k]),
      ),
      ...(p.homes || [])
        .filter((x) => !x.hidden)
        .map((x) =>
          line("home", x.title, x.description, x.pluginId + "/" + (x.page || "home"), x.pinned),
        ),
      ...data.actions.map((a, i) => line("action", a.label, a.target, i)),
    ].join("\n");
  });
  command("plugin-action", (ctx, [index, ...ids]) => {
    const action = ctx.cache.get("placements")?.actions[Number(index)];
    if (!action) throw Error("This action is no longer available.");
    const key = { track: "trackIds", album: "albumId", artist: "artistId", playlist: "playlistId" }[
      action.target
    ];
    return run(ctx, action, key ? { [key]: action.target === "track" ? ids : ids[0] } : {});
  });
  command("invoke", (ctx, [id], values) => {
    const fn = ctx.cache.get("controls")?.get(id);
    if (!fn) throw Error("This action is no longer available.");
    return fn(Object.fromEntries(values.map((v) => v.split("\t", 2))));
  });
  function duration(tracks) {
    const seconds = Math.floor(tracks.reduce((n, t) => n + (t.durationMs || 0), 0) / 1000);
    return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
  }
  function render(ctx, generation) {
    const rows = ["sections"];
    const controls = new Map();
    ctx.cache.set("controls", controls);
    const bind = (fn) => {
      if (!fn) return "";
      const id = generation + "." + controls.size;
      controls.set(id, fn);
      return id;
    };
    const row = (kind, title, detail, meta, key, art, play, actions = []) =>
      rows.push(line(kind, title, detail, meta, key, art, play, ...actions.flat()));
    const link = (d, title) => (d ? bind(() => destination(ctx, d, title)) : "");
    const play = (item) =>
      item.tracks?.length
        ? bind(() => globalThis.AurralClient.queue("play", item.tracks, 0, 0, item.title))
        : "";
    const actions = (item, origin) =>
      (item.actions || []).map((a) => [a.label, bind(() => run(ctx, a, target(a, origin, item)))]);
    const group = (pluginId, sections, origin) => {
      for (const s of sections) {
        const base = { ...origin, sectionId: s.id || undefined };
        row(
          "section",
          s.title,
          s.detail,
          s.more?.label,
          link(s.more?.destination || s.more, s.title),
        );
        if (s.type === "text") {
          if (s.body) row("body", s.body);
          for (const { label, value } of s.items) row("pair", label, value);
        } else if (s.type === "form") {
          const parse = [];
          for (const f of s.fields) {
            const key = "f" + rows.length;
            const v = s.values?.[f.key] ?? f.default;
            const options = f.options || [];
            const name =
              f.type === "boolean"
                ? String(!!v)
                : options.length
                  ? options.find((o) => o.value === v)?.label || options[0].label
                  : v;
            if (f.type === "password") continue;
            row(
              "field",
              f.label,
              name,
              f.type,
              key,
              0,
              "",
              options.map((o) => [o.label, o.value]),
            );
            parse.push((input) => {
              const raw = input[key] || "";
              if (f.required && !raw) throw Error("Enter " + f.label + ".");
              if (f.type === "number" && raw && !Number.isFinite(Number(raw)))
                throw Error("Enter a number for " + f.label + ".");
              return [
                f.key,
                f.type === "boolean"
                  ? raw === "true"
                  : f.type === "number" && raw
                    ? Number(raw)
                    : options.length
                      ? options.find((o) => o.label === raw)?.value
                      : raw,
              ];
            });
          }
          row(
            "submit",
            s.submitLabel,
            "",
            "",
            bind((input) =>
              run(
                ctx,
                {
                  pluginId,
                  id: s.actionId,
                  label: s.submitLabel,
                  confirm: s.confirm,
                  fields: s.fields.filter((f) => f.type === "password"),
                },
                base,
                Object.fromEntries(parse.map((get) => get(input))),
              ),
            ),
          );
        } else
          for (const item of s.items) {
            const count = item.unavailableTracks
              ? item.availableTracks + " of " + item.totalTracks + " tracks in Library"
              : item.totalTracks + " " + (item.totalTracks === 1 ? "track" : "tracks");
            const meta = [
              item.meta,
              item.totalTracks ? count : "",
              item.tracks?.length ? duration(item.tracks) : "",
            ]
              .filter(Boolean)
              .join(" · ");
            row(
              s.type,
              item.title,
              item.detail || item.label,
              meta,
              link(item.destination, item.title),
              globalThis.AurralPages.imageId(item.artworkUrl),
              play(item),
              actions(item, base),
            );
          }
      }
    };
    async function page(id) {
      const [pluginId, ...key] = id.split("/");
      if (!/^[a-zA-Z0-9_-]+$/.test(pluginId) || !ctx.has("pluginPages"))
        throw Error("Page unavailable.");
      const page = key.join("/") || "home";
      const path = api(pluginId);
      const d = await ctx.request(path + "/page?key=" + encodeURIComponent(page));
      const h = d.header;
      const buttons = actions(h, { page });
      const home = ctx.cache
        .get("placements")
        ?.placements?.homes.find((x) => x.pluginId === pluginId && x.page === page);
      if (home)
        buttons.push([
          home.pinned ? "Pinned in sidebar" : "Pin to sidebar",
          bind(async () => {
            await ctx.request(path + "/preferences", "PUT", { pinned: !home.pinned });
            return line("refresh", "", true);
          }),
        ]);
      row(
        "header",
        h.title,
        h.label,
        h.detail,
        "",
        globalThis.AurralPages.imageId(h.artworkUrl),
        play(h),
        buttons,
      );
      group(pluginId, d.sections, { page });
    }
    return { page, row, group, link, finish: () => rows.join("\n") };
  }
  command("sections", async (ctx, [generation, route, key, q]) => {
    const ui = render(ctx, generation);
    const config = ctx.cache.get("placements");
    const places = config?.placements;
    if (route === "plugin") await ui.page(key);
    if (route === "search" && places?.search && q.trim().length > 1) {
      const { results } = await ctx.request("/plugins/search?q=" + encodeURIComponent(q));
      for (const item of results)
        ui.row(
          "links",
          item.title,
          item.detail,
          item.sourceLabel,
          ui.link({ ...item, type: "page" }, item.title),
          globalThis.AurralPages.imageId(item.artworkUrl),
        );
    }
    if (route === "album" && config?.albumGroups) {
      const groups = await ctx
        .request("/plugins/album-groups/" + encodeURIComponent(key))
        .catch(() => null);
      if (groups?.groups?.length) {
        ui.row("group", groups.tab);
        for (const g of groups.groups)
          ui.row(
            "work",
            g.title,
            g.label,
            g.tracks.map((t) => t.trackId).join(","),
            g.page
              ? ui.link({ type: "page", pluginId: groups.pluginId, page: g.page }, g.title)
              : "",
          );
      }
    }
    if (places?.sections?.[route]) {
      const suffix = key ? "?" + route + "Id=" + encodeURIComponent(key) : "";
      const { groups } = await ctx.request("/plugins/sections/" + route + suffix);
      for (const g of groups) ui.group(g.pluginId, g.sections, { placement: route });
    }
    return ui.finish();
  });
})();
