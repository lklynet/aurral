(() => {
  const { register } = globalThis.AurralClient;
  const yes = (fields) => (key) => fields[key] === "true";
  const setPermissions = (p, current) => {
    const modern = p.has("userPermissions");
    const { permissionEditor, permissionSections } = globalThis.AurralShared;
    const editor = permissionEditor(modern);
    const permissions = { ...editor.defaults, ...current };
    const groups = permissionSections(permissions, modern);
    for (const group of groups) {
      p.group(group.title);
      for (const row of group.rows)
        p.check(row.label, row.keys[0], permissions[row.keys[0]], row.help);
    }
    return (fields) => {
      const next = { ...permissions };
      for (const group of groups)
        for (const { keys } of group.rows) for (const key of keys) next[key] = yes(fields)(keys[0]);
      return editor.payload(next);
    };
  };
  async function google(p, settings) {
    const google = settings.integrations.google || {};
    p.group();
    p.check("Enabled", "enabled", !!google.enabled);
    p.group("OAuth client");
    p.input("Client ID", "id", google.clientId);
    p.input("Redirect URI", "uri", google.redirectUri);
    p.check("Change client secret", "secret", !google.clientSecret);
    p.button("", "Save", async ({ fields }) => {
      const client = {
        enabled: yes(fields)("enabled"),
        clientId: fields.id.trim(),
        redirectUri: fields.uri.trim(),
      };
      if (yes(fields)("secret")) {
        const credentials = await p.host.secure(
          "Google",
          [{ label: "Client secret", name: "clientSecret" }],
          "Save",
        );
        if (!credentials) return;
        client.clientSecret = credentials.clientSecret;
      }
      return p.save({ integrations: { google: client } });
    });
    return "Google";
  }
  register("users", async (p) => {
    const {
      request,
      group,
      link,
      input,
      button,
      info,
      select,
      toggle,
      save,
      item,
      user,
      host,
      bootstrap,
    } = p;
    const settings = await request("/settings");
    const { security } = settings;
    if (item === "google") return google(p, settings);
    if (item === "defaults") {
      const permissions = setPermissions(p, security.defaultPermissions);
      button("", "Save", ({ fields }) =>
        save({ security: { defaultPermissions: permissions(fields) } }),
      );
      return "Default permissions";
    }
    if (item === "new") {
      group();
      input("Username", "username");
      const permissions = setPermissions(p, security.defaultPermissions);
      button("", "Add user", async ({ fields }) => {
        if (!fields.username.trim()) throw Error("Enter a username.");
        const credentials = await host.secure(
          "Add user",
          [{ label: "Password", name: "password", autocomplete: "new-password" }],
          "Add user",
        );
        if (!credentials) return;
        await request("/users", "POST", {
          username: fields.username.trim(),
          role: "user",
          password: credentials.password,
          permissions: permissions(fields),
        });
        return { path: "users", notice: "User created." };
      });
      return "Add user";
    }
    const users = await request("/users");
    const target = users.find((u) => String(u.id) === item && u.id !== user.id);
    if (target) {
      const path = "/users/" + target.id;
      group();
      info("Role", target.role === "admin" ? "Admin" : "User");
      if (target.isProtected) info("Status", "Active", "Protected recovery account");
      else
        select("Status", "status", target.status[0].toUpperCase() + target.status.slice(1), [
          "Active",
          "Suspended",
          "Disabled",
        ]);
      const sources = Object.entries(target.listenHistory || {})
        .filter(([, v]) => v)
        .map(([k]) => (k === "koito" ? "Koito" : "ListenBrainz"));
      if (sources.length) info("Listening history", sources.join(", "));
      p.check("Set new password", "password", false);
      const permissions = target.role === "admin" ? null : setPermissions(p, target.permissions);
      button("", "Save", async ({ fields }) => {
        const patch = {};
        if (fields.status) patch.status = fields.status.toLowerCase();
        if (permissions) patch.permissions = permissions(fields);
        if (yes(fields)("password")) {
          const credentials = await host.secure(
            "New password",
            [{ name: "password", label: "New password", autocomplete: "new-password" }],
            "Save",
          );
          if (!credentials) return;
          patch.password = credentials.password;
        }
        await request(path, "PATCH", patch);
        return { path: "users", notice: "User saved." };
      });
      if (target.role !== "admin" && !target.isProtected)
        button(
          "",
          "Delete user",
          async () => {
            await request(path, "DELETE");
            return { path: "users", notice: "User deleted." };
          },
          "",
          "Delete " + target.username + " and their account data?",
        );
      return target.username;
    }
    group("Users", "+ Add user", "users/new");
    link("Default permissions", "users/defaults");
    for (const u of users)
      link(
        u.username,
        u.id === user.id ? "profile" : "users/" + u.id,
        (u.role === "admin" ? "Admin" : "User") + (u.status !== "active" ? " · " + u.status : ""),
      );
    group("Sign-in & access");
    const state = bootstrap.localNetworkBypass;
    const bypass = security.localNetworkBypass?.enabled;
    if (users.length === 1 && (state?.enabled || state?.reason === "disabled"))
      toggle(
        "Local network auto-login",
        "Signs in the only admin on the trusted local network. Adding another user turns it off.",
        !!bypass,
        (enabled) => save({ security: { localNetworkBypass: { enabled } } }),
      );
    else
      info("Local network auto-login", "Off", "Only available on a server with one local admin.");
    const me = users.find((u) => u.id === user.id);
    if (me?.hubSignInOnly)
      link(
        "Allow Aurral accounts",
        "profile/password",
        "On",
        "Set a local password before turning off Aurral accounts.",
      );
    else if (security.aurralAccounts !== false)
      button(
        "Allow Aurral accounts",
        "Turn off",
        () => save({ security: { aurralAccounts: false } }),
        "Sign in with Aurral, add friends, and publish community playlists.",
        "Turn off Aurral accounts for everyone?",
      );
    else
      toggle(
        "Allow Aurral accounts",
        "Sign in with Aurral, add friends, and publish community playlists.",
        false,
        (aurralAccounts) => save({ security: { aurralAccounts } }),
      );
    if (settings.integrations.google?.clientId || bootstrap.googleLoginEnabled)
      link("Google", "users/google", settings.integrations.google?.enabled ? "On" : "Off");
    return "Users";
  });
  const events = {
    notifyDiscoveryUpdated: "Discover updated",
    notifyFlowDone: "Flow finished",
    notifyRequestMade: "Request made",
    notifyRequestAvailable: "Request available",
    notifyArtistAdded: "Artist added",
    notifyTrackAdded: "Track added",
  };
  const hostName = (url) =>
    String(url).match(/^https?:\/\/(?:[^/@]*@)?([^/?#]+)/i)?.[1] || "Webhook";
  register("notifications", async (p) => {
    const { request, group, link, button, info, input, check, item, host } = p;
    const hooks = (await request("/settings")).integrations.webhooks || [];
    const index = /^webhook-\d+$/.test(item) ? Number(item.slice(8)) : -1;
    const existing = hooks[index];
    if (item !== "webhook" && !existing) {
      group("Webhooks", "+ Add webhook", "notifications/webhook");
      if (!hooks.length) info("No webhooks yet.");
      hooks.forEach((h, i) =>
        link(
          hostName(h.url),
          "notifications/webhook-" + i,
          "",
          h.events?.map((k) => events[k]).join(", ") || "No events",
        ),
      );
      return "Notifications";
    }
    const save = async (webhooks) => {
      const latest = (await request("/settings")).integrations.webhooks || [];
      if (JSON.stringify(latest) !== JSON.stringify(hooks))
        throw Error("Webhooks have changed. Open this page again.");
      await p.save({ integrations: { webhooks } });
      return { path: "notifications", notice: "Webhooks saved." };
    };
    group();
    if (existing) info("URL", hostName(existing.url));
    check("Set webhook URL", "changeUrl", !existing);
    const headers = existing?.headers || [];
    group("Headers");
    for (const [i, h] of headers.entries()) check(h.key, "keep" + i, true, "Keep this header");
    input("Header name", "header");
    group("Body");
    check("Change body", "changeBody", false, existing?.body ? "Custom body" : "Default");
    group("Events");
    for (const [key, title] of Object.entries(events))
      check(title, key, existing ? !!existing.events?.includes(key) : true);
    async function draft(fields) {
      const checked = yes(fields);
      const names = [];
      if (checked("changeUrl") || !existing) names.push({ name: "url", label: "URL" });
      if (fields.header.trim()) names.push({ name: "value", label: "Header value" });
      if (checked("changeBody")) names.push({ name: "body", label: "Body", optional: true });
      const values = names.length ? await host.secure("Webhook", names, "Continue") : {};
      if (!values) return;
      const url = (values.url ?? existing?.url)?.trim();
      if (!url) throw Error("Enter a webhook URL.");
      const next = headers.filter((_, i) => checked("keep" + i));
      if (fields.header.trim()) next.push({ key: fields.header.trim(), value: values.value });
      return {
        url,
        headers: next,
        body: checked("changeBody") ? values.body?.trim() || null : existing?.body || null,
      };
    }
    button("", "Save", async ({ fields }) => {
      const next = await draft(fields);
      if (!next) return;
      const webhook = { ...next, events: Object.keys(events).filter(yes(fields)) };
      return save(
        existing ? hooks.map((h, i) => (i === index ? webhook : h)) : [...hooks, webhook],
      );
    });
    button("", "Test", async ({ fields }) => {
      const data = await draft(fields);
      if (data) {
        await request("/settings/webhook/test", "POST", data);
        return { notice: "Test sent." };
      }
    });
    if (existing)
      button(
        "",
        "Delete",
        () => save(hooks.filter((_, i) => i !== index)),
        "",
        "Delete this webhook?",
      );
    return existing ? "Edit webhook" : "Add webhook";
  });
  register("connect", async (p) => {
    const { group, request, link, info, input, button, check, host } = p;
    const status = await request("/connect");
    p.cache.set("connectEnabled", status.enabled);
    if (status.enabled) {
      group("Connection");
      info("Aurral Connect", status.state);
      if (status.connectUrl)
        button(
          "Connect address",
          "Copy",
          async () => {
            await host.copy(status.connectUrl);
            return { notice: "Address copied." };
          },
          status.connectUrl,
        );
      if (status.state !== "online")
        button("", "Reconnect", async () => {
          await request("/connect/reconnect", "POST");
        });
      link("People on this server", "users");
    } else {
      group("Listen away from home");
      if (!status.available) {
        info("Aurral Connect is unavailable.");
        return "Connect";
      }
      const hub = await request("/hub-link");
      if (hub.state !== "linked") {
        link("Aurral account", "profile/aurral-account", "Sign in to Aurral");
        return "Connect";
      }
    }
    group("Server details");
    input("Server name", "name", status.name || "");
    input("Address", "slug", status.slug || "", status.connectDomain);
    check("Sign in with Aurral", "login", status.allowHubSignIn);
    button(
      "",
      status.enabled ? "Save" : "Set up Aurral Connect",
      async ({ fields }) => {
        const json = {
          name: fields.name.trim(),
          slug: fields.slug.trim(),
          allowHubSignIn: yes(fields)("login"),
        };
        await request(
          status.enabled ? "/connect" : "/connect/enable",
          status.enabled ? "PATCH" : "POST",
          json,
        );
        return { notice: "Connection saved." };
      },
      "",
      status.enabled
        ? "Apply these server and address changes?"
        : "Enable remote access for this server?",
    );
    if (status.enabled)
      button(
        "",
        "Turn off Aurral Connect",
        async () => {
          await request("/connect/disable?requireHubConfirm=1", "POST");
        },
        "",
        "Turn off remote access for everyone?",
      );
    return "Connect";
  });
  register("metadata", async (p) => {
    const { integrations } = await p.request("/settings");
    p.group("Metadata server");
    p.input("Base URL", "baseUrl", integrations.metadata?.baseUrl || "");
    p.button("", "Save", ({ fields }) =>
      p.save({ integrations: { metadata: { baseUrl: fields.baseUrl.trim() } } }),
    );
    return "Metadata";
  });
})();
