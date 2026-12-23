// Wire adapter for the versioned player-connect channel, shared by both audio hosts.
(() => {
  const { line } = globalThis.AurralClient;
  const stale = "The queue has changed. Try again.";
  const oversized = "Queue is too large to move right now.";
  const ms = (value) => Math.round(Math.max(0, value || 0) * 1000);
  function fits(message) {
    // JavaScriptCore does not have a TextEncoder.
    const raw = JSON.stringify(message);
    const limit = globalThis.AurralShared.MAX_CONNECT_MESSAGE_BYTES;
    if (raw.length > limit) return false;
    let bytes = 0;
    for (const ch of raw) {
      const point = ch.codePointAt(0);
      bytes += point < 128 ? 1 : point < 2048 ? 2 : point < 65536 ? 3 : 4;
      if (bytes > limit) return false;
    }
    return true;
  }
  function mediaPath(raw) {
    const path = String(raw || "").replace(/^\/api\//, "/");
    if (
      !/^\/(?:(?:library\/(?:file-)?stream|playlists\/(?:staging-)?stream)\/|(?:deezer|previews)\/|previews\?)[^\s\\#]+$/.test(
        path,
      )
    )
      return null;
    try {
      const decoded = decodeURIComponent(path);
      if (/(?:\.\.|\\|[\0-\x1f]|(?:[?&])token=|%[0-9a-f]{2})/i.test(decoded)) return null;
    } catch {
      return null;
    }
    return path;
  }
  function toTrack(row, entryId) {
    const [
      id,
      albumId,
      duration,
      title,
      artist,
      album,
      flags,
      favoriteId,
      target,
      artistId,
      stream,
    ] = row.split("\t");
    const src = mediaPath(stream);
    if (!src) throw Error("This track can’t be transferred.");
    const library = /^\/library\/stream\/(\d+)\/(\d+)/.exec(src);
    const art = Number(albumId) ? globalThis.AurralPages.art(Number(albumId)) : null;
    const artwork =
      art && /^\/(?:library|playlists|artists|images)\//.test(art) && !/token=/i.test(art)
        ? art
        : null;
    return {
      entryId,
      id,
      title,
      artist,
      album,
      src,
      artwork,
      durationMs: Number(duration) || 0,
      ...(library ? { libraryAlbumId: library[1], libraryTrackId: library[2] } : {}),
      ...(target === "artist" ? { libraryArtistId: artistId } : {}),
      ...(favoriteId ? { favoriteId } : {}),
      ...(Number(flags) & 4
        ? { queueSource: { type: "autoplay", id: "autoplay", label: "Autoplay" } }
        : {}),
      ...(/^\/(deezer|previews)\//.test(src) ? { isPreview: true } : {}),
    };
  }
  function toRow(t, i) {
    const src = mediaPath(t?.src);
    if (!src) throw Error("This track can’t be transferred.");
    const ids = /^\/library\/stream\/(\d+)\/(\d+)/.exec(src);
    const art = t.artwork?.replace(/^\/api\//, "/");
    const key = art && !/[?&]token=/i.test(art) ? globalThis.AurralPages.imageId("/api" + art) : 0;
    return line(
      ids?.[2] || 2000000000 + i,
      ids?.[1] || key,
      Math.max(0, t.durationMs || 0),
      t.title,
      t.artist,
      t.album,
      t.queueSource?.type === "autoplay" ? 4 : 0,
      t.favoriteId,
      t.libraryArtistId ? "artist" : "",
      t.libraryArtistId,
      src,
    );
  }
  function entries(state) {
    if (!state?.queue?.length) return state?.currentTrack ? [state.currentTrack] : [];
    const order = state.playbackOrder;
    if (!order?.length) return state.queue;
    if (
      order.length !== state.queue.length ||
      new Set(order).size !== order.length ||
      order.some((i) => !state.queue[i])
    )
      throw Error(stale);
    return order.map((i) => state.queue[i]);
  }
  function display(type, state) {
    const tracks = entries(state);
    const index = state.queue?.length ? state.currentIndex : 0;
    if (tracks.length && !tracks[index]) throw Error(stale);
    return [
      line(
        type,
        index,
        ms(state.position),
        state.isPlaying ?? state.autoplay,
        state.isShuffleEnabled,
        state.repeatMode,
        state.muted ? 0 : ms(state.volume ?? 1),
        state.source?.label || "",
        state.autoplayEnabled ?? true,
        state.source?.type || "",
        state.source?.id || "",
      ),
      ...tracks.map(toRow),
    ].join("\n");
  }
  function windowOf(local, size) {
    const end = Math.min(
      local.queue.length,
      Math.max(size, local.currentIndex + size - Math.min(20, size - 1)),
    );
    const start = Math.max(0, end - size);
    const queue = local.queue.slice(start, end);
    return {
      queue,
      playbackOrder: queue.map((_, i) => i),
      currentIndex: local.currentIndex - start,
      position: local.position,
      isShuffleEnabled: local.isShuffleEnabled,
      repeatMode: local.repeatMode,
      source: local.source,
      autoplay: local.isPlaying,
    };
  }
  function initial() {
    return {
      queue: [],
      revision: 0,
      currentIndex: -1,
      position: 0,
      source: null,
      volume: 0.7,
      muted: false,
      isPlaying: false,
      isShuffleEnabled: false,
      repeatMode: "off",
      autoplayEnabled: true,
    };
  }
  function create(host) {
    const {
      MAX_CONNECT_QUEUE_ENTRIES,
      PLAYER_CONNECT_VERSION,
      detectDeviceIdentity,
      interpolatePosition,
    } = globalThis.AurralShared;
    const identity = detectDeviceIdentity(host.desktop ? { desktopPlatform: "darwin" } : {});
    const local = initial();
    const sent = new Map(),
      received = new Map();
    let online = false,
      counter = 0,
      remote = null,
      target = null,
      peers = [],
      publishedStart = 0,
      anchor = 0,
      localRows = "",
      undo,
      remoteUndo;
    let menu = "",
      outputs = [],
      output = null,
      pendingVolume;
    const id = () => host.writer + ":" + ++counter;
    const notice = (msg) => host.emit(line("notice", msg));
    const now = () =>
      interpolatePosition(
        local.position,
        (local.queue[local.currentIndex]?.durationMs || 0) / 1000,
        local.isPlaying,
        anchor,
        Date.now(),
      );
    const hello = () =>
      host.send({
        type: "player_hello",
        version: PLAYER_CONNECT_VERSION,
        writerId: host.writer,
        ...identity,
        outputLabel: output,
      });
    function publish(full) {
      if (!online) return;
      const { queue, currentIndex, ...info } = local;
      const currentTrack = queue[currentIndex] || null;
      const state = {
        ...info,
        queueIncluded: false,
        currentIndex: currentIndex - publishedStart,
        windowStart: publishedStart,
        currentTrack,
        isStarting: false,
        isLoading: false,
        canSetVolume: identity.canSetVolume,
        position: now(),
        duration: (currentTrack?.durationMs || 0) / 1000,
        outputLabel: output,
        playbackError: null,
        updatedAt: Date.now(),
      };
      if (full)
        for (const size of [MAX_CONNECT_QUEUE_ENTRIES, 200, 60, 20, 1]) {
          const w = windowOf(local, size);
          const candidate = {
            ...state,
            queue: w.queue,
            playbackOrder: w.playbackOrder,
            currentIndex: w.currentIndex,
            windowStart: currentIndex - w.currentIndex,
            queueIncluded: true,
          };
          const message = { type: "player_state", state: candidate };
          if (fits(message)) {
            publishedStart = candidate.windowStart;
            host.send(message);
            return;
          }
        }
      host.send({ type: "player_state", state });
    }
    function options() {
      const active = peers.find((p) => p.clientId === target);
      const hasQueue = target ? Boolean(remote?.currentTrack) : local.queue.length > 0;
      const rows = [line("devices", active?.name || "", peers.length, output)];
      const icon = (p) =>
        p.kind === "desktop" ? "laptop" : p.kind === "mobile" ? "smartphone" : "globe";
      const summary = (...parts) => parts.filter(Boolean).join(" · ");
      if (active)
        rows.push(
          line(
            "selected",
            active.clientId,
            active.name,
            summary(active.isPlaying ? "Playing" : "Connected", active.outputLabel),
            icon(active),
          ),
        );
      if (peers.length)
        rows.push(
          line(
            target ? "pull" : "selected",
            "self",
            "This device",
            target && hasQueue ? "Move playback here" : summary(identity.name, output),
            "laptop",
          ),
        );
      for (const p of peers) {
        if (p.clientId === target) continue;
        const move = hasQueue && !p.hasQueue;
        const detail = p.hasQueue
          ? summary(p.isPlaying ? "Playing" : "Paused", p.trackTitle, p.outputLabel)
          : move
            ? "Move playback here"
            : "Control device";
        rows.push(line(move ? "move" : "attach", p.clientId, p.name, detail, icon(p)));
        if (!target && hasQueue && p.hasQueue)
          rows.push(
            line(
              "move",
              p.clientId,
              "Move playback to " + p.name,
              "Replace queue and move",
              "play.fill",
            ),
          );
      }
      if (target) rows.push(line("detach", "", "Stop controlling", "", "xmark"));
      for (const choice of outputs)
        rows.push(
          line(
            choice.selected ? "chosen" : "speaker",
            choice.key,
            choice.name,
            choice.detail,
            choice.icon || "speaker.wave.2",
          ),
        );
      const next = rows.join("\n");
      if (menu !== next) {
        menu = next;
        host.emit(next);
      }
    }
    function update(snapshot) {
      const split = snapshot.indexOf("\n");
      const h = (split < 0 ? snapshot : snapshot.slice(0, split)).split("\t");
      const rows = split < 0 ? "" : snapshot.slice(split + 1);
      const changed = rows !== localRows;
      if (changed) {
        const available = new Map();
        for (const track of local.queue) {
          if (!available.has(track.src)) available.set(track.src, []);
          available.get(track.src).push(track.entryId);
        }
        local.queue = rows
          ? rows.split("\n").map((row) => {
              const t = toTrack(row, "");
              t.entryId = available.get(t.src)?.shift() || id();
              return t;
            })
          : [];
        localRows = rows;
        local.revision++;
      }
      const previous = local.currentIndex;
      local.currentIndex = local.queue.length ? Number(h[0]) : -1;
      local.position = Number(h[2]) / 1000 || 0;
      anchor = Date.now();
      local.volume = Number(h[3]) / 1000;
      local.muted = local.volume === 0;
      local.repeatMode =
        h[19] === "true" ? "smart" : h[5] === "true" ? "one" : h[4] === "true" ? "all" : "off";
      local.source = h[6]
        ? { type: h[7] || "page", id: h[11]?.slice(0, 128) || "library", label: h[6] }
        : null;
      local.isPlaying = h[17] === "true";
      local.isShuffleEnabled = h[18] === "true";
      local.autoplayEnabled = h[20] !== "false";
      publish(changed || previous !== local.currentIndex);
      options();
    }
    function attach(next, moved = false, returned = "local") {
      if (next === target) return;
      if (online) host.send({ type: "player_attach", targetClientId: next });
      if (!target && next) {
        local.position = now();
        anchor = Date.now();
        local.isPlaying = false;
        if (moved) {
          local.queue = [];
          localRows = "";
          local.revision++;
          local.currentIndex = -1;
          local.position = 0;
        }
        publish(true);
        host.emit(moved ? "moved" : "park");
      }
      if (!next) host.emit(returned);
      target = next;
      remote = null;
      remoteUndo = null;
      pendingVolume = null;
      options();
    }
    function send(to, command, after) {
      if (!to || !online) {
        notice("Device offline");
        return;
      }
      const requestId = id();
      const message = { type: "player_command", targetClientId: to, command, requestId };
      if (!fits(message)) {
        notice(oversized);
        return;
      }
      sent.set(requestId, { to, after, expires: Date.now() + 10000 });
      host.send(message);
    }
    function exportQueue() {
      if (!local.queue.length) return;
      const snapshot = windowOf(local, MAX_CONNECT_QUEUE_ENTRIES);
      snapshot.position = now();
      return snapshot;
    }
    function move(to, snapshot) {
      if (!snapshot?.queue?.length) {
        attach(to);
        return;
      }
      const revision = local.revision,
        from = target,
        idx = local.currentIndex;
      const payload = { type: "transfer_in", snapshot };
      if (
        !fits({
          type: "player_command",
          command: payload,
          targetClientId: to,
          requestId: "x".repeat(128),
        })
      ) {
        notice(oversized);
        return;
      }
      if (!from && local.isPlaying) host.emit("pause");
      send(to, payload, () => {
        if (target !== from) return;
        if (
          !from &&
          (local.revision !== revision || local.currentIndex !== idx || local.isPlaying)
        ) {
          notice("Playback moved. Your new queue was kept here.");
          return;
        }
        attach(to, !from);
      });
    }
    function choose(action, key) {
      const from = target;
      if (action === "attach") attach(key);
      else if ((action === "pull" && !remote?.currentTrack) || action === "detach") attach(null);
      else if (action === "pull" || action === "move") {
        if (from)
          send(from, { type: "export_snapshot" }, (msg) => {
            if (from !== target) return;
            if (!msg.snapshot) {
              notice("No queue to move.");
              return;
            }
            if (action === "move") {
              move(key, msg.snapshot);
              return;
            }
            const body = display("transfer_in", msg.snapshot);
            attach(null, false, body);
          });
        else move(key, exportQueue());
      } else if (action === "speaker") host.speaker?.(key);
    }
    function acknowledge(requestId, ok, error) {
      const item = received.get(requestId);
      if (!item) return;
      received.delete(requestId);
      const reply = {
        type: "player_command_result",
        requestId,
        toClientId: item.fromClientId,
        ok,
        error,
        revision: local.revision,
      };
      if (ok && item.snapshot) reply.snapshot = item.snapshot;
      if (ok && (item.command.type === "clear_queue" || item.command.type === "clear_upcoming")) {
        undo = { token: id(), revision: local.revision, expires: Date.now() + 8000 };
        reply.undoToken = undo.token;
      }
      if (ok && host.blocked?.()) reply.autoplayBlocked = true;
      host.send(reply);
    }
    function execute(msg) {
      const cmd = msg.command;
      if (cmd.revision !== undefined && cmd.revision !== local.revision) throw Error(stale);
      if (cmd.type === "undo_clear") {
        if (
          !undo ||
          cmd.undoToken !== undo.token ||
          undo.revision !== local.revision ||
          undo.expires < Date.now() ||
          (cmd.expectedRevision !== undefined && cmd.expectedRevision !== local.revision)
        )
          throw Error(stale);
        undo = null;
      }
      if (cmd.type === "export_snapshot") {
        const snapshot = exportQueue();
        if (
          snapshot &&
          !fits({
            type: "player_command_result",
            requestId: msg.requestId,
            toClientId: msg.fromClientId,
            ok: true,
            snapshot,
          })
        )
          throw Error(oversized);
        msg.snapshot = snapshot;
        return "pause";
      }
      if (cmd.type === "transfer_in") return display(cmd.type, cmd.snapshot);
      if (["play_queue", "queue_next", "add_to_queue"].includes(cmd.type)) {
        const queue = cmd.tracks;
        const index = queue.findIndex((t) => t.id === String(cmd.startTrackId));
        return display(cmd.type, {
          queue,
          source: cmd.source,
          currentIndex: Math.max(0, index),
          autoplay: true,
          isShuffleEnabled: cmd.shuffle || false,
        });
      }
      if (cmd.type === "start_radio" || cmd.type === "start_library_queue") {
        const radio = cmd.type === "start_radio";
        const first = cmd.first;
        const spec = radio ? cmd.seed : cmd.spec;
        const firstRows = cmd.initialTracks?.length ? cmd.initialTracks : first ? [first] : [];
        const results =
          firstRows.length && !radio
            ? Promise.resolve([])
            : host
                .request(radio ? "/library/radio" : "/library/tracks/queue", {
                  ...spec,
                  limit: radio ? 50 : 100,
                  ...(radio ? {} : { shuffle: !!cmd.shuffle }),
                })
                .then((data) =>
                  globalThis.AurralPages.present(
                    [radio ? "radio" : "random", "1", "0", "false", "", ""],
                    data,
                  )
                    .split("\n")
                    .slice(1),
                );
        return results.then((rows) => {
          const initial = firstRows.map(toRow);
          const firstPath = initial[0]?.split("\t")[10];
          const queue = initial.concat(
            rows.filter((r) => r.split("\t")[10] !== firstPath && mediaPath(r.split("\t")[10])),
          );
          if (!queue.length) throw Error("No playable tracks");
          return [
            line(
              "play_queue",
              Math.max(
                0,
                firstRows.findIndex((t) => t.id === String(cmd.startTrackId)),
              ),
              0,
              true,
              !!cmd.shuffle,
              "off",
              1000,
              cmd.label,
              true,
              radio ? "radio" : "tracks",
              spec.trackIds?.[0] || "",
            ),
            ...queue,
          ].join("\n");
        });
      }
      if (cmd.type === "remove_entry") {
        const i = local.queue.findIndex((t) => t.entryId === cmd.entryId);
        if (i < 0) throw Error(stale);
        return line(cmd.type, i);
      }
      if (cmd.type === "reorder_upcoming") {
        const ids = cmd.entryIds;
        const start = local.currentIndex + 1;
        const old = local.queue.slice(start, start + ids.length);
        const map = new Map(old.map((track, i) => [track.entryId, start + i]));
        if (!ids.length || new Set(ids).size !== ids.length || ids.some((key) => !map.has(key)))
          throw Error(stale);
        return line(cmd.type, ...ids.map((key) => map.get(key)));
      }
      if (cmd.type === "skip_to" && !local.queue[cmd.playbackIndex]) throw Error(stale);
      return line(
        cmd.type,
        cmd.type === "seek"
          ? ms(cmd.position)
          : cmd.type === "set_volume"
            ? ms(cmd.volume)
            : (cmd.muted ?? cmd.enabled ?? cmd.playbackIndex ?? ""),
      );
    }
    function incoming(msg) {
      const { requestId } = msg;
      if (received.has(requestId)) return;
      received.set(requestId, msg);
      const accept = (body) => {
        if (!received.has(requestId)) return;
        if (target) attach(null);
        host.emit(line("incoming", requestId) + "\n" + body);
      };
      const fail = (e) => acknowledge(requestId, false, e.message);
      try {
        const message = execute(msg);
        if (typeof message === "string") accept(message);
        else void message.then(accept, fail);
      } catch (e) {
        fail(e);
      }
    }
    function onMessage(event) {
      try {
        if (event.type === "player_roster") {
          peers = event.devices.filter((d) => d.clientId !== event.selfClientId);
          options();
        } else if (event.type === "player_state_request") publish(true);
        else if (event.type === "player_command") incoming(event);
        else if (event.type === "player_command_result") {
          const pending = sent.get(event.requestId);
          if (!pending || event.fromClientId !== pending.to) return;
          sent.delete(event.requestId);
          if (!event.ok) {
            notice(event.error || "Couldn’t control device");
            return;
          }
          if (event.autoplayBlocked) notice("Tap Play on the device to start audio.");
          pending.after?.(event);
        } else if (event.type === "player_detached" && target === event.targetClientId) {
          const name = peers.find((p) => p.clientId === target)?.name;
          attach(null);
          notice("Disconnected from " + (name || "remote device"));
        } else if (event.type === "player_state" && target && event.fromClientId === target) {
          const state = event.state;
          if (
            !state.queueIncluded &&
            (!remote || remote.revision !== state.revision) &&
            state.currentTrack
          ) {
            host.send({ type: "player_attach", targetClientId: target });
            return;
          }
          const prev = remote;
          remote = state.queueIncluded ? state : { ...prev, ...state };
          if (!remote.currentTrack) {
            remote.queue = [];
            remote.playbackOrder = [];
          }
          const full =
            !prev ||
            state.queueIncluded ||
            prev.currentIndex !== remote.currentIndex ||
            prev.currentTrack?.entryId !== remote.currentTrack?.entryId;
          host.emit(
            full
              ? display("mirror", remote)
              : line(
                  "tick",
                  remote.currentIndex,
                  ms(remote.position),
                  remote.isPlaying,
                  remote.isShuffleEnabled,
                  remote.repeatMode,
                  remote.muted ? 0 : ms(remote.volume),
                  remote.source?.label || "",
                  remote.autoplayEnabled ?? true,
                ),
          );
          options();
        }
      } catch (e) {
        notice(e.message);
      }
    }
    function relay(type, args, rows) {
      const revision = remote?.revision;
      const list = entries(remote);
      let cmd = { type };
      if (type === "radio")
        cmd = { type: "start_radio", seed: { trackIds: [args[0]] }, label: args[1] };
      else if (type === "play_queue" || type === "queue_next" || type === "add_to_queue") {
        const [index, label, route, key, shuffle] = args;
        const window = Math.max(0, Math.min(Number(index) - 20, rows.length - 200));
        const tracks = rows.slice(window, window + 200).map((row) => toTrack(row, id()));
        if (type !== "play_queue" && rows.length > tracks.length) throw Error(oversized);
        if (type === "play_queue") {
          cmd.startTrackId = tracks[Number(index) - window]?.id;
          cmd.shuffle = shuffle === "true";
        }
        if (label) cmd.source = { type: route || "page", id: key || "library", label };
        cmd.tracks = tracks;
      } else if (type === "set_volume" || type === "seek") {
        const key = type === "seek" ? "position" : "volume";
        cmd[key] = Number(args[0]) / 1000;
        if (Date.now() - (host.lastMotion || 0) < 110) {
          pendingVolume = cmd;
          return;
        }
        host.lastMotion = Date.now();
        pendingVolume = null;
      } else if (type === "skip_to") {
        if (!list[Number(args[0])]) throw Error(stale);
        cmd = { type, revision, playbackIndex: Number(args[0]) + (remote?.windowStart || 0) };
      } else if (type === "remove_entry") {
        const entryId = list[Number(args[0])]?.entryId;
        if (!entryId) throw Error(stale);
        cmd = { type, revision, entryId };
      } else if (type === "reorder_upcoming") {
        const start = remote.currentIndex + 1;
        const ids = list.slice(start).map((t) => t.entryId);
        const a = Number(args[0]) - start,
          b = Number(args[1]) - start;
        if (a < 0 || b < 0 || !ids[a] || !ids[b]) throw Error(stale);
        ids.splice(b, 0, ...ids.splice(a, 1));
        cmd = { type, revision, entryIds: ids };
      } else if (type === "clear_queue" || type === "clear_upcoming") {
        const device = target;
        send(device, { type, revision }, (reply) => {
          if (device !== target || !reply.undoToken) return;
          remoteUndo = {
            type: "undo_clear",
            undoToken: reply.undoToken,
            expectedRevision: reply.revision,
          };
          host.emit(line("undo", type));
        });
        return;
      } else if (type === "undo_clear") {
        if (!remoteUndo) throw Error(stale);
        cmd = remoteUndo;
        remoteUndo = null;
      } else if (type === "set_autoplay") cmd.enabled = args[0] === "true";
      send(target, cmd);
    }
    function command(message) {
      const [head, ...rows] = message.split("\n");
      const [action, ...args] = head.split("\t");
      try {
        if (action === "ack")
          acknowledge(
            args[0],
            args[1] === "true",
            args[1] === "true" ? undefined : "Couldn’t apply playback command.",
          );
        else if (action === "select") choose(...args);
        else if (action === "refresh") host.refresh?.();
        else if (target) relay(action, args, rows);
      } catch (e) {
        notice(e.message);
      }
    }
    return {
      command,
      receive: onMessage,
      update(data) {
        try {
          update(data);
        } catch (e) {
          notice(e.message);
        }
      },
      outputs(items, label) {
        outputs = items;
        const next = label || null;
        const changed = output !== next;
        output = next;
        options();
        if (online && changed) {
          hello();
          publish(false);
        }
      },
      connected() {
        online = true;
        hello();
        publish(true);
      },
      disconnected() {
        online = false;
        received.clear();
        sent.clear();
        if (target) {
          attach(null);
          notice("Connection lost. Select a device again once reconnected.");
        }
        peers = [];
        options();
      },
      tick() {
        if (remote?.isPlaying) host.redraw?.();
        if (pendingVolume && target) {
          send(target, pendingVolume);
          pendingVolume = null;
        }
        for (const [request, item] of sent) {
          if (item.expires > Date.now()) continue;
          sent.delete(request);
          notice("The device didn’t respond.");
        }
      },
    };
  }
  globalThis.AurralDevices = Object.freeze({ create, mediaPath, fits });
})();
