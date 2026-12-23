(() => {
  const { command, line, queue } = globalThis.AurralClient;
  command("autoplay-setting", (ctx, [enabled]) => {
    ctx.host.autoplay = enabled === "true";
    return "updated";
  });
  command("autoplay", async (ctx, [seed], rows) => {
    const queue = rows
      .map((row) => row.split("\t"))
      .map(([id, artist]) => ({ libraryTrackId: id || null, artist }));
    const exclude = queue
      .flatMap((track) => (track.libraryTrackId ? [track.libraryTrackId] : []))
      .slice(-500);
    const radio = seed
      ? { trackIds: [seed] }
      : globalThis.AurralShared.radioSeedFor(queue.slice(-5).reverse());
    if (!radio.trackIds.length && !radio.artists?.length) return "0\ttracks";
    const data = await ctx.request("/library/radio", "POST", { ...radio, exclude });
    return globalThis.AurralPages.present(["radio", "1", "0", "false", "", ""], data);
  });
  command("pulse", async (ctx, [stream]) => {
    const ref = /^\/library\/stream\/(\d+)\/(\d+)$/.exec(stream);
    const key = ref
      ? "libraryAlbumId=" + ref[1] + "&libraryTrackId=" + ref[2]
      : "streamPath=" + encodeURIComponent(stream);
    const { pulse } = await ctx.request("/visualizer/pulse?" + key).catch(() => ({}));
    return line("pulse", pulse?.fps || 0, pulse?.levels || "");
  });
  function reference(row) {
    const path = row[10];
    const library = /^\/library\/stream\/(\d+)\/(\d+)$/.exec(path);
    const job = /^\/playlists\/stream\/([^/?]+)$/.exec(path);
    if (job) return { jobId: decodeURIComponent(job[1]) };
    if (!library) return null;
    const songId = row[7]?.startsWith("song:recording:") ? row[7] : undefined;
    return { trackId: Number(library[2]), albumId: Number(library[1]), songId };
  }
  // Re-resolve file identities without playing, and keep the old entry's local
  // flags only for the same recording. Missing entries must not shift the cursor.
  async function restore(ctx, rows) {
    if (!rows.length || !ctx.user?.id) return;
    const [header, ...items] = rows.map((r) => r.split("\t"));
    const current = Number(header[0]);
    if (
      header[1] !== "tracks" ||
      !Number.isSafeInteger(current) ||
      current < 0 ||
      current >= items.length ||
      header[13] !== String(ctx.user.id) ||
      header[14] !== ctx.user.username ||
      header[15] !== ctx.host.server
    )
      return;
    if (items.some((r) => r.length !== 11)) return;
    const refs = items.map(reference);
    const hasRefs = refs.some(Boolean);
    const canResolve = hasRefs && refs.length <= 1000 && ctx.has("queueResolution");
    const data = canResolve
      ? await ctx.request("/play-queue/resolve", "POST", { refs }).catch(() => null)
      : null;
    const keep = [];
    let offset = -1;
    for (const [i, fields] of items.entries()) {
      const t = data?.tracks?.[i];
      if (refs[i]) {
        if (data && !t) continue;
        if (t) {
          const updated = queue("track", [t]).split("\n")[1].split("\t");
          updated[6] = fields[6];
          updated[7] = fields[7];
          if (!updated[8] && fields[8] === "artist") {
            updated[8] = fields[8];
            updated[9] = fields[9];
          }
          fields.splice(0, 11, ...updated);
        }
      } else if (
        !/^\/(?:deezer|previews)\/[^\\#]+$/.test(fields[10]) ||
        /(?:token=|\.\.)/.test(fields[10])
      )
        continue;
      if (i === current) offset = keep.length;
      keep.push(line(...fields));
    }
    if (!keep.length) return;
    header[0] = Math.max(offset, 0);
    if (offset < 0) header[2] = 0;
    return [line("local", header[16] || 0), line(...header), ...keep].join("\n");
  }
  command("restore-queue", async (ctx, args, rows) => {
    if (!ctx.user?.id) return "empty";
    const local = await restore(ctx, rows);
    if (local) return local;
    return pull(ctx, 0);
  });
  async function pull(ctx, seen) {
    const { queue: remote } = await ctx.request("/play-queue");
    if (!remote || remote.changed <= seen || !remote.tracks.length) return "empty";
    const name = remote.changedBy.replace(/ [0-9a-f]{4,8}$/, "");
    return queue(
      "remote",
      remote.tracks,
      remote.currentIndex,
      remote.positionMs,
      name,
      remote.changed,
    );
  }
  command("pull-queue", (ctx, [seen]) => pull(ctx, Number(seen)));
  command("save-queue", async (ctx, [current, position, running, seen], rows) => {
    const device = ctx.host.writer;
    if (!ctx.user?.id || !device) return "empty";
    if (!rows.length) {
      await ctx.request("/play-queue", "DELETE", { device, changed: Number(seen) });
      ctx.cache.delete("last-queue");
      return "cleared";
    }
    const allowed = (p) =>
      /^\/(?:library|playlists)\/stream\/[A-Za-z0-9_/.%-]+$/.test(p) && !p.includes("..");
    if (!allowed(rows[Number(current)])) return "ignored";
    const streamPaths = rows.filter(allowed);
    const cursor = rows.slice(0, Number(current)).filter(allowed).length;
    const key = JSON.stringify([cursor, streamPaths]);
    const positionMs = Number(position);
    const last = ctx.cache.get("last-queue");
    const at = Date.now();
    if (
      last?.key === key &&
      (Math.abs(last.positionMs - positionMs) < 1000 ||
        (running === "true" && at - last.at < 30000))
    )
      return "ignored";
    const { changed } = await ctx.request("/play-queue", "PUT", {
      device,
      current: cursor,
      positionMs,
      streamPaths,
    });
    if (!changed) return "ignored";
    ctx.cache.set("last-queue", { key, positionMs, at });
    return line("synced", changed);
  });
})();
