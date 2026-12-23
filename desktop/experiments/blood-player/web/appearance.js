(() => {
  const { register, command, line } = globalThis.AurralClient;
  const endpoint = "/users/me/theme";
  const scheme = { system: "System", light: "Light", dark: "Dark" };
  const defaults = {
    light: {
      chrome: "#efefef",
      surface: "#ffffff",
      textSubtle: "#737373",
      textMuted: "#525252",
      text: "#171717",
      accent: "#171717",
      accentContrast: "#ffffff",
      surfaceRaised: "#f1f1f1",
      surfacePopover: "#e4e4e4",
      surfaceHover: "#d0d0d0",
      surfaceSelected: "#e2e2e2",
    },
    dark: {
      chrome: "#050505",
      surface: "#000000",
      textSubtle: "#8a8a8a",
      textMuted: "#b3b3b3",
      text: "#ffffff",
      accent: "#ffffff",
      accentContrast: "#000000",
      surfaceRaised: "#0e0e0e",
      surfacePopover: "#0e0e0e",
      surfaceHover: "#1b1b1b",
      surfaceSelected: "#1e1e1e",
    },
  };
  const rgb = (hex) => Number.parseInt(hex.slice(1, 7), 16);
  const blend = (bg, text, a) => {
    const channel = (shift) =>
      Math.round(((rgb(bg) >> shift) & 255) * (1 - a) + ((rgb(text) >> shift) & 255) * a);
    return channel(16) * 65536 + channel(8) * 256 + channel(0);
  };
  const activeMode = (host, doc) =>
    doc.appearance === "system" ? (host.light ? "light" : "dark") : doc.appearance;
  const themes = (doc) => [...globalThis.AurralShared.BUILT_IN_THEMES, ...doc.themes];
  async function getDocument(p, refresh = false) {
    const S = globalThis.AurralShared;
    if (!refresh && p.cache.has("theme")) return p.cache.get("theme");
    const data = p.user?.id ? await p.request(endpoint) : null;
    const doc = S.normalizeThemeDocument(data?.theme);
    p.cache.set("theme", doc);
    return doc;
  }
  function paint(p, doc) {
    const S = globalThis.AurralShared;
    const mode = activeMode(p.host, doc);
    const theme = themes(doc).find((t) => t.id === doc.themeId) || S.BUILT_IN_THEMES[0];
    const art = doc.matchArtwork ? p.cache.get("accent") : null;
    const colors = art
      ? S.createThemePalette(S.tintSeedWithArtwork(S.getThemeSeed(theme, mode), art))
      : theme.id === "aurral"
        ? defaults[mode]
        : S.getThemePalette(theme, mode);
    p.host.palette?.(colors, mode);
    return [
      ...[
        "chrome",
        "surface",
        "surfaceRaised",
        "surfacePopover",
        "surfaceHover",
        "surfaceSelected",
        "text",
        "textMuted",
        "textSubtle",
        "accent",
        "accentContrast",
      ].map((key) => rgb(colors[key])),
      blend(colors.surfaceRaised, colors.text, 0.08),
      blend(colors.surfaceRaised, colors.text, 0.17),
      doc.matchArtwork,
      mode,
    ].join(",");
  }
  command("palette", async (p, [tone, refresh]) => {
    const color = Number(tone);
    if (Number.isInteger(color) && color > 0 && color <= 0xffffff)
      p.cache.set("accent", "#" + color.toString(16).padStart(6, "0"));
    else p.cache.delete("accent");
    return line("palette", paint(p, await getDocument(p, refresh === "refresh")));
  });
  register("appearance", async (p) => {
    const S = globalThis.AurralShared;
    const doc = await getDocument(p);
    const mode = activeMode(p.host, doc);
    async function save(changes) {
      const next = { ...doc, ...changes };
      const { theme } = await p.request(endpoint, "PUT", { theme: next });
      const saved = S.normalizeThemeDocument(theme);
      p.cache.set("theme", saved);
      return { path: "appearance" };
    }
    const all = themes(doc);
    if (p.item === "custom" || p.item.startsWith("edit/")) {
      const existing = doc.themes.find((t) => t.id === p.item.slice(5));
      const selected = existing || all.find((t) => t.id === doc.themeId) || all[0];
      if (!existing && doc.themes.length >= S.MAX_CUSTOM_THEMES)
        throw Error("Remove a custom theme before adding another.");
      p.group();
      p.input("Theme name", "name", existing?.name || "");
      for (const style of ["light", "dark"]) {
        const seed = S.getThemeSeed(selected, style);
        p.group(scheme[style]);
        for (const role of S.THEME_SEED_ROLES) {
          const name = role[0].toUpperCase() + role.slice(1);
          p.input(name, style + "." + role, seed[role] || "");
        }
      }
      p.button("", "Save theme", async ({ fields }) => {
        const name = fields.name.trim();
        if (!name) throw Error("Name your theme.");
        const id =
          existing?.id ||
          S.createThemeId(
            name,
            all.map((t) => t.id),
          );
        const next = { name, id };
        for (const style of ["light", "dark"])
          next[style] = Object.fromEntries(
            S.THEME_SEED_ROLES.map((role) => [role, fields[style + "." + role]]),
          );
        const theme = S.normalizeTheme(next);
        return save({ themeId: id, themes: [...doc.themes.filter((t) => t.id !== id), theme] });
      });
      if (existing)
        p.button(
          "",
          "Delete theme",
          () =>
            save({
              themeId: existing.id === doc.themeId ? "aurral" : doc.themeId,
              themes: doc.themes.filter((t) => t.id !== existing.id),
            }),
          "",
          "Remove " + existing.name + "?",
        );
      p.link("Cancel", "appearance");
      return existing ? "Edit theme" : "Custom theme";
    }
    p.group("Color scheme");
    p.row("scheme", "Color scheme", "", doc.appearance, "", ({ selection }) => {
      if (!Object.hasOwn(scheme, selection)) throw Error("Choose an appearance.");
      return save({ appearance: selection });
    });
    p.group("Theme");
    for (const t of all) {
      const palette = S.getThemePalette(t, mode);
      p.row(
        "theme",
        t.name,
        t.id === doc.themeId ? "active" : "",
        [palette.surface, palette.text, palette.accent].map(rgb).join(","),
        t.id,
        () => save({ themeId: t.id }),
      );
    }
    p.row("theme", "Custom", "", "", "", () => ({ path: "appearance/custom" }));
    if (doc.themes.some((t) => t.id === doc.themeId))
      p.link("Edit theme", "appearance/edit/" + doc.themeId);
    p.toggle(
      "Immersive mode",
      "Tint the app and player with album colors.",
      doc.matchArtwork,
      (matchArtwork) => save({ matchArtwork }),
    );
    if (
      p.has("supporterLogo") &&
      p.has("supporterKeys") &&
      (await p.request("/settings/supporter").catch(() => null))?.supporter
    )
      p.choice(
        "Sidebar logo",
        doc.goldRecord ? "Gold record" : "Aurral logo",
        ["Gold record", "Aurral logo"],
        (label) => save({ goldRecord: label === "Gold record" }),
      );
    return "Appearance";
  });
})();
