(() => {
  const { line, command } = globalThis.AurralClient;
  const encode = encodeURIComponent;
  command("welcome", async (p, [op, arg]) => {
    const { request, cache } = p;
    const { welcomeArtists, insertRelatedArtists, DISCOVERY_FEEDBACK_LIMIT } =
      globalThis.AurralShared;
    let grid = cache.get("artists") || welcomeArtists;
    const choices = () => grid.filter((a) => a.picked);
    if (op === "history") {
      const services = ["spotify", "youtube", "listenbrainz"];
      if (p.user?.role === "admin") services.push("navidrome", "plex", "jellyfin");
      else {
        const [plex, servers] = await Promise.all([
          request("/plex").catch(() => null),
          p.has("sharedHistoryServers") ? request("/history-servers").catch(() => null) : null,
        ]);
        if (servers?.configured.navidrome?.configured) services.push("navidrome");
        if (plex?.connected) services.push("plex");
        if (servers?.configured.jellyfin?.configured) services.push("jellyfin");
      }
      return line("history", ...services);
    }
    if (op === "save") {
      const artists = choices().map(({ id, name }) => ({ id, name }));
      if (artists.length) await request("/discover/feedback/artists", "POST", { artists });
      cache.delete("artists");
      cache.delete("results");
      return "finished";
    }
    let results;
    if (op === "pick") {
      const hit = (cache.get("results") || grid).find((a) => a.id === arg);
      if (!hit) throw Error("Choose an artist from this page.");
      const previous = grid.find((a) => a.id === arg);
      const picked = !previous?.picked;
      if (picked && choices().length >= DISCOVERY_FEEDBACK_LIMIT)
        throw Error("You’ve reached the limit.");
      const next = { ...hit, ...previous, picked };
      grid =
        cache.has("results") && picked
          ? [next, ...grid.filter((a) => a.id !== arg)]
          : grid.map((a) => (a.id === arg ? next : a));
      if (picked && previous?.related !== "shown") {
        const related = await request(
          "/artists/" + encode(arg) + "/similar?limit=10&artistName=" + encode(hit.name),
        ).catch(() => null);
        grid = insertRelatedArtists(grid, next, related?.artists || null);
      }
      cache.set("artists", grid);
    }
    if (op === "search" && arg.trim().length >= 2) {
      const data = await request("/search?q=" + encode(arg.trim()) + "&scope=artist&limit=15");
      results = data.scope === "artist" ? data.items : [];
    }
    if (results) cache.set("results", results);
    else cache.delete("results");
    const set = new Set(choices().map((a) => a.id));
    return [
      line(
        "grid",
        set.size,
        DISCOVERY_FEEDBACK_LIMIT,
        choices().some((a) => a.related === "failed"),
      ),
      ...(results || grid).map((a) =>
        line(a.name, a.id, globalThis.AurralPages.portrait(a.id), set.has(a.id)),
      ),
    ].join("\n");
  });
})();
