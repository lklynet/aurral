(() => {
  const { register } = globalThis.AurralClient;
  const int = (raw, label, min = 1, max = 1000) => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max)
      throw Error(label + " must be between " + min + " and " + max + ".");
    return n;
  };
  const options = (p, label, key, value, rows, help) => {
    const entry = rows.find((o) => o.value === value);
    p.select(
      label,
      key,
      entry?.label || rows[0].label,
      rows.map((o) => o.label),
      help,
    );
    return (fields) => rows.find((o) => o.label === fields[key])?.value;
  };
  const configFor = (settings, d) => ({ ...d.defaults, ...settings.integrations[d.key] });
  const enabled = (settings, d) => configFor(settings, d).enabled ?? d.enabledDefault;
  async function client(p, d, settings) {
    const { button, input, check, group, request, save } = p;
    const existing = configFor(settings, d);
    const extract = {},
      sensitive = [];
    group();
    for (const f of d.fields) {
      const value = existing[f.key],
        key = f.key;
      if (f.type === "password") {
        sensitive.push(f);
        check(value ? "Change " + f.label : f.label, "set-" + key, !value);
      } else if (f.type === "toggle") {
        check(f.label, key, key === "enabled" && !enabled(settings, d) ? true : !!value, f.help);
        extract[key] = (fields) => fields[key] === "true";
      } else if (f.type === "select") {
        extract[key] = options(p, f.label, key, value, f.options, f.help);
      } else {
        input(f.label, key, value ?? "", f.help);
        extract[key] = (fields) =>
          f.type !== "number"
            ? fields[key]?.trim()
            : fields[key]
              ? int(fields[key], f.label)
              : undefined;
      }
    }
    async function config(fields) {
      const raw = Object.fromEntries(
        Object.entries(extract).map(([key, get]) => [key, get(fields)]),
      );
      const required = sensitive.filter((f) => fields["set-" + f.key] === "true");
      if (required.length) {
        const values = await p.host.secure(
          d.label,
          required.map((f) => ({
            label: f.label,
            name: f.key,
            optional: !d.validation.required.includes(f.key),
          })),
          "Continue",
        );
        if (!values) return null;
        Object.assign(raw, values);
      }
      const missing = d.validation.required.find(
        (key) => !String(raw[key] ?? existing[key] ?? "").trim(),
      );
      if (missing && raw.enabled)
        throw Error("Enter " + d.fields.find((f) => f.key === missing)?.label + ".");
      return raw;
    }
    button("", "Save", async ({ fields }) => {
      const body = await config(fields);
      if (body) return save({ integrations: { [d.key]: body } });
    });
    if (d.testConnection)
      button("", "Test connection", async ({ fields }) => {
        const body = await config(fields);
        if (!body) return;
        const result = await request("/settings/download-clients/" + d.key + "/test", "POST", {
          ...existing,
          ...body,
        });
        return {
          notice: result.warning ? "Reachable, but its service isn’t connected." : "Connected.",
          preserve: true,
        };
      });
    if (d.key === "slskd") {
      const state = await request("/settings/slskd/managed").catch(() => null);
      if (state?.installed) {
        group("Managed slskd");
        const action = (title, task, confirmation) =>
          button(
            "",
            title,
            async () => {
              await request("/settings/slskd/managed/" + task, "POST");
            },
            "",
            confirmation,
          );
        action("Rescan", "rescan");
        action("Update", "update", "Update managed slskd?");
        action("Rotate API key", "api-key/rotate", "Replace the managed key?");
        action("Switch to manual", "switch-manual", "Stop using managed slskd?");
        action("Uninstall", "uninstall", "Remove managed slskd?");
      }
    }
    return d.label;
  }
  function quality(p, profile) {
    const { QUALITY_TIERS } = globalThis.AurralShared;
    const tiers = profile.order.map((id) => QUALITY_TIERS.find((t) => t.id === id)).filter(Boolean);
    const save = (patch) => p.save({ qualityProfile: { ...profile, ...patch } });
    p.group("Quality");
    for (const [n, tier] of tiers.entries()) {
      if (tier.id === profile.cutoff) p.info(tier.label, "Cutoff");
      else
        p.toggle(tier.label, "", profile.enabled.includes(tier.id), (on) =>
          save({
            enabled: on
              ? [...profile.enabled, tier.id]
              : profile.enabled.filter((id) => id !== tier.id),
          }),
        );
      const ranks = tiers.map((_, i) => String(i + 1));
      p.choice(tier.label + " priority", String(n + 1), ranks, (value) => {
        const order = [...profile.order];
        order.splice(n, 1);
        order.splice(Number(value) - 1, 0, tier.id);
        return save({ order });
      });
    }
    p.group("Upgrades");
    const labels = tiers.filter((t) => profile.enabled.includes(t.id));
    p.choice(
      "Cutoff",
      labels.find((t) => t.id === profile.cutoff)?.label || "Not set",
      labels.map((t) => t.label),
      (name) => save({ cutoff: labels.find((t) => t.label === name).id }),
      "Stop upgrading at this quality.",
    );
    p.toggle(
      "Automatic upgrades",
      "Look for better copies of downloaded tracks.",
      profile.automaticUpgrades,
      (automaticUpgrades) => save({ automaticUpgrades }),
    );
    p.input(
      "Upgrade interval",
      "interval",
      profile.intervalDays ?? 2,
      "Days between upgrade checks.",
    );
    p.button("", "Save", ({ fields }) =>
      save({ intervalDays: int(fields.interval, "Interval", 1, 365) }),
    );
    return "Advanced quality";
  }
  function mappings(p, list, defs) {
    if (p.item === "mappings") {
      p.group("Remote path mappings", "+ Add mapping", "downloads/mapping");
      if (!list.length) p.info("No remote path mappings");
      for (const [i, m] of list.entries())
        p.link(
          defs[m.source]?.label || "All sources",
          "downloads/mapping-" + i,
          "",
          m.remote + " → " + m.local,
        );
      return "Remote path mappings";
    }
    const index = /^mapping-\d+$/.test(p.item) ? Number(p.item.slice(8)) : -1;
    const existing = list[index];
    p.group();
    const labels = [
      { label: "All sources", value: "all" },
      ...Object.values(defs)
        .filter((d) => d.key !== "ytdlp")
        .map((d) => ({ label: d.label, value: d.key })),
    ];
    const source = options(p, "Source", "source", existing?.source || "all", labels);
    p.input("Remote path", "remote", existing?.remote);
    p.input("Local path", "local", existing?.local);
    async function save(next) {
      if (
        JSON.stringify((await p.request("/settings")).pathMappings || []) !== JSON.stringify(list)
      )
        throw Error("The mappings have changed. Reopen this page.");
      await p.save({ pathMappings: next });
      return { path: "downloads/mappings", notice: "Mappings saved." };
    }
    p.button("", "Save", ({ fields }) => {
      const mapping = {
        source: source(fields),
        remote: fields.remote.trim(),
        local: fields.local.trim(),
      };
      if (!mapping.remote || !mapping.local) throw Error("Enter both paths.");
      return save(existing ? list.map((m, i) => (i === index ? mapping : m)) : [...list, mapping]);
    });
    if (existing)
      p.button(
        "",
        "Remove",
        () => save(list.filter((_, i) => i !== index)),
        "",
        "Remove this mapping?",
      );
    return existing ? "Edit mapping" : "Add mapping";
  }
  async function prowlarr(p, value) {
    const { group, input, check, button, request } = p;
    group("Connection");
    check("Enabled", "enabled", !!value.enabled);
    input("Server URL", "url", value.url);
    check("Change API key", "key", !value.apiKey);
    const sources = value.enabled
      ? await request("/settings/prowlarr/indexers").catch(() => null)
      : null;
    if (sources?.indexers.length) {
      group("Indexers");
      for (const indexer of sources.indexers) {
        const config = value.indexers?.[indexer.id];
        check(indexer.name, "enable-" + indexer.id, config?.enabled !== false);
        input("Priority", "order-" + indexer.id, config?.priority ?? indexer.priority);
      }
    }
    button("", "Save", async ({ fields }) => {
      const patch = { enabled: fields.enabled === "true", url: fields.url.trim() };
      if (fields.key === "true") {
        const data = await p.host.secure(
          "Prowlarr",
          [{ label: "API key", name: "apiKey" }],
          "Save",
        );
        if (!data) return;
        patch.apiKey = data.apiKey;
      }
      if (sources) {
        patch.indexers = { ...value.indexers };
        for (const f of sources.indexers)
          patch.indexers[f.id] = {
            ...patch.indexers[f.id],
            enabled: fields["enable-" + f.id] === "true",
            priority: int(fields["order-" + f.id], "Priority"),
          };
      }
      return p.save({ integrations: { prowlarr: patch } });
    });
    button(
      "",
      "Test connection",
      async () => {
        await request("/settings/prowlarr/test", "POST");
        return { notice: "Connected." };
      },
      "Test saved settings.",
    );
    return "Prowlarr";
  }
  register("downloads", async (p) => {
    const { item, request, group, link, cache, button, info } = p;
    const [settings, { clients }] = await Promise.all([
      request("/settings"),
      request("/settings/download-clients"),
    ]);
    const definitions = Object.values(clients);
    const profile = settings.qualityProfile;
    const available = definitions.filter((d) => !enabled(settings, d));
    if (item === "add-client") {
      group();
      if (!available.length) info("All download sources are enabled");
      for (const d of available) link(d.label, "downloads/" + d.key, "", d.subtitle);
      return "Add source";
    }
    if (Object.hasOwn(clients, item)) return client(p, clients[item], settings);
    if (item === "quality") return quality(p, profile);
    if (item.startsWith("mapping")) return mappings(p, settings.pathMappings || [], clients);
    if (item === "prowlarr") return prowlarr(p, settings.integrations.prowlarr || {});
    const plugins = await request("/plugins").catch(() => null);
    const sources = definitions
      .filter((d) => enabled(settings, d))
      .map((d) => {
        const config = configFor(settings, d);
        const ok = d.healthKey
          ? p.bootstrap[d.healthKey]
          : d.validation.required.every((k) => !!config[k]);
        return {
          id: d.key,
          name: d.label,
          path: "downloads/" + d.key,
          priority: config.priority,
          help: d.key === "ytdlp" ? "YouTube Music · Tracks only" : d.subtitle,
          status: ok ? "On" : "Set up",
        };
      });
    if (plugins && !plugins.safeMode)
      for (const plugin of plugins.plugins.filter((t) => t.enabled && t.manifest?.downloadSource))
        sources.push({
          id: plugin.id,
          name: plugin.manifest.name,
          path: "plugins/" + plugin.id,
          priority: plugin.priority,
          help: "Plugin",
          status: "On",
          plugin: true,
        });
    sources.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
    group("Download sources", available.length ? "+ Add source" : "", "downloads/add-client");
    if (!sources.length)
      info("No download sources", "", "Add a source to start downloading music.");
    for (const source of sources) link(source.name, source.path, source.status, source.help);
    if (sources.length > 1) {
      for (const [i, s] of sources.entries())
        p.choice(
          s.name + " priority",
          String(i + 1),
          sources.map((_, n) => String(n + 1)),
          async (value) => {
            const order = sources.slice();
            order.splice(i, 1);
            order.splice(Number(value) - 1, 0, s);
            const integrations = {};
            for (const [n, d] of order.entries()) {
              const priority = 10 * (n + 1);
              if (d.priority === priority) continue;
              if (d.plugin)
                await request("/plugins/" + encodeURIComponent(d.id), "PUT", { priority });
              else integrations[d.id] = { priority };
            }
            if (Object.keys(integrations).length) await p.save({ integrations });
          },
        );
    }
    const { QUALITY_PRESETS, qualityPresetOf } = globalThis.AurralShared;
    const preset = qualityPresetOf(profile);
    const choice = { lossless: "Lossless", smaller: "Smaller files" };
    const save = (patch) => p.save({ qualityProfile: { ...profile, ...patch } });
    group("Quality");
    p.choice(
      "Preferred quality",
      choice[preset] || "Custom",
      Object.values(choice),
      (name) => save(QUALITY_PRESETS[name === "Lossless" ? "lossless" : "smaller"]),
      preset === "lossless"
        ? "Prefer FLAC. Allow MP3 or AAC as a fallback."
        : preset === "smaller"
          ? "Prefer MP3 or AAC. Allow FLAC as a fallback."
          : "Choose formats below.",
    );
    p.toggle(
      "Automatic upgrades",
      "Look for better copies of downloaded tracks.",
      !!profile.automaticUpgrades,
      (automaticUpgrades) => save({ automaticUpgrades }),
    );
    link("Advanced quality", "downloads/quality", "", "Formats, cutoff and upgrade interval");
    if (sources.length === 1 && sources[0].id === "ytdlp")
      p.row(
        "description",
        "",
        "yt-dlp downloads tracks in AAC. Add another source for FLAC, full albums or upgrades.",
      );
    group();
    button("Indexers and remote paths", cache.get("connections") ? "Hide" : "Show", () => {
      cache.set("connections", !cache.get("connections"));
    });
    if (cache.get("connections")) {
      link(
        "Prowlarr",
        "downloads/prowlarr",
        settings.integrations.prowlarr?.enabled ? "On" : "Off",
      );
      link("Remote path mappings", "downloads/mappings", settings.pathMappings?.length || "None");
    }
    return "Downloads";
  });
})();
