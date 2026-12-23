(() => {
  const { register } = globalThis.AurralClient;
  const files = "/library/files";
  const defaults = "/library/monitoring/defaults";
  const exclusions = "/library/monitoring/exclusions";
  const readOnly = files + "/read-only-folders";
  const encode = encodeURIComponent;
  const count = (n, title) => n + " " + title + (n === 1 ? "" : "s");
  async function monitoring(p) {
    const S = globalThis.AurralShared;
    const { group, select, input, check, button, info, cache, request } = p;
    const data = await request(defaults);
    const apply = async (rules) => {
      await request(defaults, "PUT", { rules });
      cache.delete("rules");
      return { path: "library", notice: "Default rules saved." };
    };
    const preview = cache.get("rules");
    if (preview) {
      group("Review changes");
      info(count(preview.artistCount, "artist"), "", S.describeMonitoringRules(preview.rules));
      const downloads = S.describeDownloadCount({
        releases: preview.releaseCount,
        tracks: preview.trackCount,
      });
      info(downloads ? "Aurral will download " + downloads + "." : "No new downloads right now.");
      if (preview.failedArtistCount)
        info(count(preview.failedArtistCount, "artist") + " could not be checked.");
      button("", "Save rules", () => apply(preview.rules));
      button("", "Cancel", () => {
        cache.delete("rules");
      });
      return "Default rules";
    }
    const r = data.rules;
    group("What to download");
    check("New releases", "newReleases", r.newReleases);
    const options = (title, key, list) =>
      select(
        title,
        key,
        list.find((o) => o.value === r[key])?.label,
        list.map((o) => o.label),
      );
    options("Back catalogue", "catalog", S.CATALOG_OPTIONS);
    input("Since a year", "sinceYear", r.sinceYear || "");
    input("Latest releases", "latestCount", r.latestCount);
    group("Release types");
    for (const item of S.RELEASE_TYPE_OPTIONS)
      check(item.label, item.value, r.types.includes(item.value));
    group("Also include");
    for (const item of S.EXTRA_TYPE_OPTIONS)
      check(item.label, item.value, r.extraTypes.includes(item.value));
    group();
    options("Edition", "edition", S.EDITION_OPTIONS);
    input("Top tracks", "topTracks", r.topTracks);
    button("", data.artistCount ? "Review changes" : "Save rules", async ({ fields: f }) => {
      const catalog = S.CATALOG_OPTIONS.find((o) => o.label === f.catalog)?.value;
      const chosen = (list) => list.filter((o) => f[o.value] === "true").map((o) => o.value);
      const rules = {
        catalog,
        newReleases: f.newReleases === "true",
        sinceYear: catalog === "since" ? Number(f.sinceYear) : null,
        latestCount: Number(f.latestCount),
        types: chosen(S.RELEASE_TYPE_OPTIONS),
        extraTypes: chosen(S.EXTRA_TYPE_OPTIONS),
        edition: S.EDITION_OPTIONS.find((o) => o.label === f.edition)?.value,
        topTracks: Number(f.topTracks),
      };
      if (!rules.newReleases && catalog === "none" && !rules.topTracks)
        throw Error("Choose a back catalogue, new releases or top tracks.");
      if (!data.artistCount) return apply(rules);
      cache.set("rules", await request(defaults + "/preview", "POST", { rules }));
    });
    return "Default rules";
  }
  async function friends(p) {
    const path = "/friend-libraries";
    const data = await p.request(path);
    p.group("Friend libraries");
    if (!data.linked) p.link("Aurral account", "profile/aurral-account", "Sign in to Aurral");
    const action = (item, title, route, method, ask) =>
      p.button(
        "@" + item.handle,
        title,
        async () => {
          await p.request(path + route, method);
        },
        "",
        ask,
      );
    for (const f of data.pendingIncoming) {
      action(f, "Accept", "/" + encode(f.id) + "/accept", "POST");
      action(f, "Decline", "/" + encode(f.id), "DELETE", "Decline this offer?");
    }
    for (const f of data.connected) {
      action(f, "Sync", "/" + encode(f.id) + "/sync", "POST");
      action(
        f,
        "Remove",
        "/" + encode(f.id),
        "DELETE",
        "Remove this friend’s Library? Copied tracks stay.",
      );
    }
    for (const f of data.outgoing)
      action(f, "Stop sharing", "/" + encode(f.id), "DELETE", "End access immediately?");
    for (const f of data.eligibleFriends)
      action(
        f,
        "Share Library",
        "/share/" + encode(f.handle),
        "PUT",
        "Allow @" + f.handle + " to stream or copy music?",
      );
    if (
      data.linked &&
      ![data.outgoing, data.connected, data.pendingIncoming, data.eligibleFriends].some(
        (list) => list.length,
      )
    )
      p.info("No friend libraries yet.");
    return "Friend libraries";
  }
  async function ingest(p) {
    const { cache, group, info, input, button, check, select, request } = p;
    const pending = cache.get("import");
    if (pending) {
      const { result, body } = pending;
      group("Review import");
      info(count(result.audioFiles, "music file") + " found", "", "Aurral skips duplicates.");
      info("From", "", result.sourcePath);
      info("To", "", result.downloadRoot);
      info(
        "What happens to the files?",
        body.mode === "move" ? "Move" : body.mode === "copy" ? "Copy" : "Hard link",
      );
      info("Watch", body.monitor);
      info("Fill in missing tags", body.fillTags ? "On" : "Off");
      button(
        "",
        "Start import",
        async () => {
          await request(files + "/ingest", "POST", body);
          cache.delete("import");
          return { path: "library", notice: "Import started." };
        },
        "",
        body.mode === "move" ? "Move the files and remove empty source folders?" : "",
      );
      button("", "Cancel", () => {
        cache.delete("import");
      });
    } else {
      group("Import from");
      input("Path", "path");
      select("What happens to the files?", "mode", "Keep originals", [
        "Keep originals",
        "Move into Library",
      ]);
      group("After import");
      check("Fill in missing tags", "fillTags", false);
      select("Watch", "monitor", "Tracks", ["Nothing", "Tracks", "Albums"]);
      button("", "Review import", async ({ fields: f }) => {
        if (!f.path.trim()) throw Error("Enter the folder path.");
        const result = await request(files + "/ingest/check", "POST", {
          sourcePath: f.path.trim(),
        });
        const mode =
          f.mode === "Move into Library" ? "move" : result.hardlink.available ? "hardlink" : "copy";
        cache.set("import", {
          result,
          body: {
            sourcePath: result.sourcePath,
            mode,
            monitor: f.monitor === "Nothing" ? "none" : f.monitor.toLowerCase(),
            fillTags: f.fillTags === "true",
          },
        });
      });
    }
    return "Import a folder";
  }
  register("library", async (p) => {
    const { group, link, request, info, button, input, item } = p;
    if (item === "monitoring") return monitoring(p);
    if (item === "friends" && p.has("friendLibraries")) return friends(p);
    if (item === "import") return ingest(p);
    if (item === "excluded") {
      const entries = await request(exclusions);
      group();
      if (!entries.length) info("No excluded music");
      for (const entry of entries)
        button(
          entry.title,
          "Allow again",
          async () => {
            await request(exclusions + "/" + encode(entry.id), "DELETE");
          },
          entry.artistName,
        );
      return "Excluded music";
    }
    if (item === "playlist-files") {
      const data = await request("/settings/playlist-files");
      group();
      info("Folder", "", data.folder);
      return "Playlist files";
    }
    if (item === "folder") {
      const data = await request("/settings");
      group();
      input("Path", "path", data.downloadFolderPath, "Stores downloads, imports and flow tracks.");
      button(
        "",
        "Save",
        ({ fields }) => {
          if (!fields.path.trim()) throw Error("Enter a folder path.");
          return p.save({ downloadFolderPath: fields.path.trim() });
        },
        "",
        "Change the Library folder?",
      );
      return "Library folder";
    }
    if (item === "add-folder") {
      group();
      input("Path", "path", "", "Files stay untouched.");
      button("", "Add folder", async ({ fields }) => {
        if (!fields.path.trim()) throw Error("Enter the folder path.");
        await request(readOnly, "POST", { path: fields.path.trim() });
        return { path: "library", notice: "Folder added." };
      });
      return "Add read-only folder";
    }
    if (item === "cleanup") {
      group();
      button(
        "Clean up Library",
        "Start cleanup",
        async () => {
          await request(files + "/cleanup", "POST");
          return { path: "library", notice: "Cleanup started." };
        },
        "Review the Library folder before organizing your files.",
        "Organize files in the Library folder?",
      );
      return "Clean up Library";
    }
    const [state, { folders }, settings, monitor, excluded] = await Promise.all([
      request(files),
      request(readOnly),
      request("/settings"),
      request(defaults),
      request(exclusions),
    ]);
    if (state.operation) {
      const op = state.operation;
      group("Library files");
      button(op.kind || "Operation", "Refresh", () => {}, op.status);
      if (op.error) info("Error", "", op.error);
    }
    group("Folders", "+ Add read-only", "library/add-folder");
    link(
      "Library folder",
      "library/folder",
      settings.downloadFolderPath,
      "Aurral manages these files.",
    );
    for (const folder of folders) {
      button(
        folder.path,
        folder.insideLibraryFolder ? "Manage folder" : "Remove folder",
        async () => {
          await request(readOnly, "DELETE", { path: folder.path });
        },
        "Read-only",
        folder.insideLibraryFolder
          ? "Allow Aurral to replace and delete these files?"
          : "Remove this folder? Files stay on disk.",
      );
    }
    group("Followed artists");
    link(
      "Default rules",
      "library/monitoring",
      count(monitor.artistCount, "artist"),
      globalThis.AurralShared.describeMonitoringRules(monitor.rules),
    );
    link(
      "Excluded music",
      "library/excluded",
      excluded.length ? excluded.length + " excluded" : "None",
    );
    group("Tools");
    link("Import a folder", "library/import");
    link("Clean up Library", "library/cleanup");
    link("Playlist files", "library/playlist-files", "M3U");
    if (p.has("friendLibraries")) link("Friend libraries", "library/friends");
    return "Library";
  });
})();
