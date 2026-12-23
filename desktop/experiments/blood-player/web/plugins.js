(() => {
  const { register } = globalThis.AurralClient;
  const api = (id) => "/plugins/" + encodeURIComponent(id);
  const details = (p, fields, values, secrets = [], prefix = "") => {
    const parse = [],
      secure = [];
    for (const [i, f] of fields.entries()) {
      const key = prefix + "item" + i;
      const value = values[f.key] ?? f.default;
      if (f.type === "boolean") {
        p.check(f.label, key, !!value, f.help);
        parse.push((form) => [f.key, form[key] === "true"]);
      } else if (f.type === "select" && f.options?.length) {
        const list = f.options.map((o) => ({ name: o.label || o.value, id: o.value }));
        p.select(
          f.label,
          key,
          list.find((o) => o.id === value)?.name || list[0].name,
          list.map((o) => o.name),
          f.help,
        );
        parse.push((form) => [f.key, list.find((o) => o.name === form[key])?.id]);
      } else if (f.type === "password") {
        const saved = !!value || secrets.includes(f.key);
        p.check(saved ? "Change " + f.label : f.label, key, !saved && !!f.required, f.help);
        if (saved) p.check("Clear " + f.label, prefix + "clear" + i, false);
        secure.push({ key: f.key, change: key, clear: prefix + "clear" + i, label: f.label });
      } else {
        p.input(f.label, key, Array.isArray(value) ? value.join(", ") : (value ?? ""), f.help);
        parse.push((form) => {
          const raw = (form[key] || "").trim();
          if (f.required && !raw) throw Error("Enter " + f.label + ".");
          if (f.type === "number" && raw) {
            const n = Number(raw);
            if (!Number.isFinite(n)) throw Error("Enter a number for " + f.label + ".");
            return [f.key, n];
          }
          return [f.key, raw];
        });
      }
    }
    return async (form) => {
      const settings = Object.fromEntries(parse.map((get) => get(form)));
      const changes = secure.filter((s) => form[s.change] === "true");
      const clearSecrets = secure
        .filter((s) => form[s.clear] === "true" && form[s.change] !== "true")
        .map((s) => s.key);
      if (changes.length) {
        const response = await p.host.secure(
          "Plugin settings",
          changes.map((s, i) => ({ name: "value" + i, label: s.label })),
          "Save",
        );
        if (!response) return;
        changes.forEach((s, i) => {
          settings[s.key] = response["value" + i];
        });
      }
      if (prefix) return { settings, clearSecrets };
      for (const name of clearSecrets) settings[name] = "";
      return { settings };
    };
  };
  globalThis.AurralPluginFields = details;
  register("my-plugins", async (p) => {
    const { plugins } = p.has("pluginPersonalSettings")
      ? await p.request("/plugins/personal")
      : { plugins: [] };
    if (!plugins.length) {
      p.group();
      p.info(
        "No personal plugin options",
        "",
        "Personal settings appear here when a plugin offers them.",
      );
    }
    for (const plugin of plugins) {
      const path = api(plugin.id);
      p.group(plugin.name);
      if (plugin.home) {
        p.button(plugin.home.title, "Open", () => ({
          redirect: "plugin",
          key: plugin.id + "/" + plugin.home.page,
          label: plugin.home.title,
        }));
        p.toggle("Pin " + plugin.home.title + " to sidebar", "", plugin.pinned, async (pinned) => {
          await p.request(path + "/preferences", "PUT", { pinned });
        });
      }
      if (plugin.fields.length) {
        const data = details(
          p,
          plugin.fields,
          plugin.values,
          plugin.configuredSecrets,
          plugin.id + ".",
        );
        p.button("", "Save", async ({ fields }) => {
          const body = await data(fields);
          if (body) await p.request(path + "/personal-settings", "PUT", body);
        });
      }
      for (const placement of plugin.placements) {
        const hidden = new Set(plugin.hiddenPlacements);
        p.toggle(placement.label, "", !hidden.has(placement.key), async (visible) => {
          if (visible) hidden.delete(placement.key);
          else hidden.add(placement.key);
          await p.request(path + "/preferences", "PUT", { hiddenPlacements: [...hidden] });
        });
      }
      if (Object.keys(plugin.values).length || plugin.configuredSecrets.length)
        p.button(
          "",
          "Disconnect",
          async () => {
            await p.request(path + "/personal-settings", "DELETE");
          },
          "",
          "Remove your saved personal settings and credentials for " + plugin.name + "?",
        );
    }
    return "My plugins";
  });
  function installed(p, plugin) {
    const { group, button, info, toggle, request, input } = p;
    const { manifest, id } = plugin;
    const path = api(id);
    const patch = async (body) => {
      await request(path, "PUT", body);
      return { notice: "Plugin saved." };
    };
    group();
    if (manifest) {
      toggle("On", manifest.description, plugin.enabled, (enabled) => patch({ enabled }));
      if (manifest.uses?.length) info("Uses", manifest.uses.join(", "));
      info("Version", manifest.version);
      if (manifest.repository)
        button(
          "Source",
          "Open",
          () => {
            p.host.open(manifest.repository);
          },
          manifest.repository,
        );
      if (plugin.capabilities.length) {
        group("Adds");
        for (const c of plugin.capabilities)
          toggle(c.label, c.kind, c.enabled, (on) => patch({ capabilities: { [c.key]: on } }));
      }
      if (manifest.settings.length || manifest.test || manifest.downloadSource) {
        group("Settings");
        const data = details(p, manifest.settings, plugin.settings);
        if (manifest.downloadSource) input("Priority", "priority", plugin.priority);
        if (manifest.settings.length || manifest.downloadSource)
          button("", "Save", async ({ fields }) => {
            const values = await data(fields);
            if (!values) return;
            if (manifest.downloadSource) values.priority = Number(fields.priority);
            return patch(values);
          });
        if (manifest.test)
          button("", "Test", async () => {
            const result = await request(path + "/test", "POST");
            return {
              notice: result.ok === false ? "Connection failed." : "Test completed.",
              preserve: true,
            };
          });
      }
    } else info("Can’t load this plugin.");
    group();
    if (plugin.sourceUrl)
      button(
        "",
        "Update",
        async () => {
          await request(path + "/update", "POST");
        },
        "",
        "Update " + (manifest?.name || id) + "?",
      );
    button(
      "",
      "Remove",
      async () => {
        await request(path, "DELETE");
        return { path: "plugins", notice: "Plugin removed." };
      },
      "",
      "Remove " + (manifest?.name || id) + "?",
    );
    return manifest?.name || id;
  }
  async function install(p) {
    const key = "inspect";
    const checked = p.cache.get(key);
    p.group("Install from a link");
    if (!checked) {
      p.input("Link", "link");
      p.button("", "Inspect", async ({ fields }) => {
        const url = fields.link.trim();
        if (!url.startsWith("https://")) throw Error("Enter an HTTPS link.");
        p.cache.set(key, await p.request("/plugins/install/inspect", "POST", { url }));
      });
    } else {
      for (const { manifest, capabilities, installedVersion } of checked.plugins) {
        const name = manifest.name + " " + manifest.version;
        if (installedVersion === manifest.version) p.info(name, "Installed");
        else
          p.button(
            name,
            "Install",
            async () => {
              await p.request("/plugins/install", "POST", {
                token: checked.token,
                ids: [manifest.id],
              });
              p.cache.delete(key);
              return { path: "plugins/" + manifest.id, notice: "Installed. Turn on to use." };
            },
            capabilities.map((c) => c.label).join(", "),
            "Install " + name + " on this server?",
          );
      }
      p.button("", "Cancel", async () => {
        await p.request("/plugins/install/" + encodeURIComponent(checked.token), "DELETE");
        p.cache.delete(key);
        return { path: "plugins" };
      });
    }
    return "Install from a link";
  }
  register("plugins", async (p) => {
    const { request, item, group, link, info, button, toggle, cache, host } = p;
    if (item === "install") return install(p);
    const list = await request("/plugins");
    cache.set("pluginsInstalled", list.plugins.length > 0);
    const plugin = list.plugins.find((x) => x.id === item);
    if (plugin) return installed(p, plugin);
    const ids = new Set(list.plugins.map((x) => x.id));
    if (list.plugins.length) {
      group("Installed");
      for (const entry of list.plugins)
        link(
          entry.manifest?.name || entry.id,
          "plugins/" + entry.id,
          entry.error ? "Can’t load" : !entry.enabled ? "Off" : entry.ready ? "On" : "Needs setup",
          entry.manifest?.description,
        );
      if (list.plugins.some((x) => x.update))
        button(
          "",
          "Update all",
          async () => {
            await request("/plugins/updates", "POST");
          },
          "",
          "Update all plugins?",
        );
    }
    group("Available");
    const catalog = await request("/plugins/catalog").catch(() => null);
    if (!catalog)
      button("Couldn’t load the plugin catalog", "Try again", async () => {
        await request("/plugins/catalog?refresh=1");
      });
    else
      for (const { manifest, capabilities } of catalog.plugins) {
        if (ids.has(manifest.id)) continue;
        button(
          manifest.name,
          "Install",
          async () => {
            await request("/plugins/catalog/install", "POST", { id: manifest.id });
            return { path: "plugins/" + manifest.id, notice: "Installed. Turn on to use." };
          },
          [manifest.description, ...capabilities.map((c) => c.label)].filter(Boolean).join(" · "),
          "Install " + manifest.name + " on this server?",
        );
      }
    link("Install from a link", "plugins/install");
    group("Build with an agent");
    button(
      "Developer key",
      "Create key",
      async () => {
        const { key } = await request("/plugins/dev-keys", "POST");
        const copied = await host.secure(
          "Developer key",
          [{ name: "key", label: "Keep it private.", readonly: true, value: key }],
          "Copy",
        );
        if (copied) await host.copy(key);
      },
      "",
      "Create a temporary key to manage plugins?",
    );
    const keys = await request("/plugins/dev-keys");
    for (const key of keys.keys)
      button(
        "••••" + key.hint,
        "Revoke",
        async () => {
          await request("/plugins/dev-keys/" + key.id, "DELETE");
        },
        "Expires " + new Date(key.expiresAt).toLocaleString(),
        "Revoke this key?",
      );
    group("Safe mode");
    if (list.safeModeForced) info("Safe mode", "On", "Enabled by the server environment.");
    else
      toggle(
        "Safe mode",
        "Turn off all plugins to troubleshoot.",
        list.safeMode,
        async (enabled) => {
          await request("/plugins/safe-mode", "PUT", { enabled });
        },
      );
    return "Plugins";
  });
})();
