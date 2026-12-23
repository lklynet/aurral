(() => {
  const { command, register, queue } = globalThis.AurralClient;
  command("mini", async (p, [op, term]) => {
    if (!p.host.desktop) throw Error("Desktop is unavailable.");
    if (op === "activity") {
      const args = ["activity", "1", "0", "false", "", ""];
      return globalThis.AurralPages.present(
        args,
        await p.request(globalThis.AurralPages.request(args)),
      );
    }
    if (!term || term.trim().length < 2) return "0\ttracks";
    const d = await p.request("/search/library?q=" + encodeURIComponent(term.trim()) + "&limit=6");
    const tracks = d.tracks
      .filter((t) => t.streamPath)
      .slice(0, 5)
      .map((t) => ({
        ...t,
        artist: t.artistName,
        album: t.albumTitle,
        libraryTrackId: t.id,
        songId: t.trackMbid ? "song:recording:" + t.trackMbid : "",
      }));
    return queue("mini", tracks);
  });
  register("desktop", (p) => {
    const state = p.host.desktopSettings();
    const update = (key) => (checked) => {
      const error = p.host.changeDesktop(key, checked);
      if (error) throw Error(error);
    };
    p.group("App");
    if (state.supportsLogin)
      p.toggle("Open at login", "Starts in the menu bar", state.openAtLogin, update("openAtLogin"));
    else p.info("Open at login", "Unavailable", "Requires an installed app.");
    p.toggle(
      "Discord Rich Presence",
      "Shares the playing track while Discord is running",
      state.discordPresence,
      update("discordPresence"),
    );
    p.toggle(
      "Close to menu bar",
      "Keeps Aurral running when you close the window. Turn off to quit instead.",
      state.closeToTray,
      update("closeToTray"),
    );
    p.info("Run Aurral on this computer", "Eden", "This build connects to a separate test server.");
    p.group("Updates");
    p.info("Version", state.version, "Automatic updates are off for this build.");
    return "Desktop";
  });
})();
