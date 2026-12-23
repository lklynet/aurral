(() => {
  const { register } = globalThis.AurralClient;
  const count = (n, label) => n + " " + label + (n === 1 ? "" : "s");
  const encode = encodeURIComponent;
  const ago = (time) => {
    const minutes = Math.max(0, Math.floor((Date.now() - new Date(time).getTime()) / 60000));
    if (!Number.isFinite(minutes)) return "";
    if (minutes < 1) return "Just now";
    if (minutes < 60) return count(minutes, "minute") + " ago";
    if (minutes < 1440) return count(Math.floor(minutes / 60), "hour") + " ago";
    return count(Math.floor(minutes / 1440), "day") + " ago";
  };
  const device = (ua) => {
    if (!ua) return "Unknown device";
    const brand =
      [
        ["Edg/", "Edge"],
        ["Firefox/", "Firefox"],
        ["Chrome/", "Chrome"],
        ["Safari/", "Safari"],
      ].find(([v]) => ua.includes(v))?.[1] || ua.split(/[\s/(]/)[0];
    const system = [
      ["iPhone", "iPhone"],
      ["iPad", "iPad"],
      ["Mac OS", "Mac"],
      ["Windows", "Windows"],
      ["Android", "Android"],
      ["Linux", "Linux"],
    ].find(([v]) => ua.includes(v))?.[1];
    return system ? brand + " on " + system : brand;
  };
  async function devices({ request, group, info, button, cache }) {
    const { sessions } = await request("/auth/sessions");
    group("Signed-in devices");
    const limit = cache.get("sessionLimit") || 30;
    const sorted = sessions
      .slice()
      .sort((a, b) => Number(b.current) - Number(a.current) || b.lastUsedAt - a.lastUsedAt);
    for (const session of sorted.slice(0, limit)) {
      const name = device(session.userAgent);
      if (session.current) info(name, "This device", ago(session.lastUsedAt));
      else
        button(
          name,
          "Sign out",
          async () => {
            await request("/auth/sessions/" + encode(session.id), "DELETE");
          },
          ago(session.lastUsedAt),
          "Sign out " + name + "?",
        );
    }
    if (limit < sessions.length)
      button("", "Show more", () => {
        cache.set("sessionLimit", limit + 30);
      });
    return "Devices";
  }
  const activeLinks = (links) =>
    links.filter((link) => link.shareFiles && (!link.expiresAt || link.expiresAt > Date.now()));
  async function links({ request, group, info, button, host }) {
    const { links } = await request("/share-links");
    const active = activeLinks(links);
    if (!active.length) {
      group();
      info("No shared links");
    }
    for (const link of active) {
      group(link.title);
      button(link.artistName || link.kind, "Copy link", async () => {
        await host.copy(link.url);
        return { notice: "Copied link." };
      });
      const label = link.kind === "playlist" ? "Stop sharing" : "Stop files";
      button(
        "",
        label,
        async () => {
          await request("/share-links/" + encode(link.id), "DELETE");
        },
        ago(link.createdAt),
        label + " for " + link.title + "?",
      );
    }
    return "Shared links";
  }
  async function apiKey(p, path, selection) {
    if (selection === "yes") {
      await p.request(path + "/rotate", "POST");
      return { notice: "API key rotated." };
    }
    if (!["copy", "show"].includes(selection)) throw Error("Choose how to use this API key.");
    const { apiKey } = await p.request(path);
    if (!apiKey) throw Error("No API key available.");
    if (
      selection === "show" &&
      !(await p.host.secure(
        "API key",
        [{ name: "key", label: "Keep it private.", readonly: true, value: apiKey }],
        "Copy",
      ))
    )
      return;
    await p.host.copy(apiKey);
    return { notice: "Copied API key." };
  }
  function keyRow(p, path = "/users/me/api-key") {
    p.row(
      "api",
      "API key",
      path === "/auth/api-key"
        ? "Gives admin access. Send it as an X-Api-Key header or api_key query parameter."
        : "Acts as you. Send it as an X-Api-Key header or api_key query parameter. Keep it private.",
      "",
      "Rotate API key? The old key will stop working.",
      ({ selection }) => apiKey(p, path, selection),
    );
  }
  register("profile", async function profile(p) {
    const { item, group, link, request, has, toggle, user, row, button, info, host, bootstrap } = p;
    if (item === "devices") return devices(p);
    if (item === "shared-links") return links(p);
    if (item === "aurral-account") {
      const hub = await request("/hub-link");
      group();
      if (hub.state === "linked") {
        info("@" + hub.handle, "Linked");
        if (hub.canRemoveSignIn || !hub.allowSignIn)
          toggle("Sign in with Aurral", "", hub.allowSignIn, async (allowSignIn) => {
            await request("/hub-link/sign-in", "PUT", { allowSignIn });
          });
        toggle("Share listening with friends", "", hub.sharing, async (shared) => {
          await request("/hub-link/sharing", "PUT", { shared });
        });
        if (hub.canRemoveSignIn)
          button(
            "",
            "Unlink account",
            async () => {
              await request("/hub-link", "DELETE");
            },
            "",
            "Unlink @" + hub.handle + "?",
          );
        else link("Set a password to unlink this account", "profile/password");
      } else if (hub.state === "pending") {
        button("Complete sign-in", "Open Aurral", () => {
          host.open(hub.origin + "/link?code=" + encode(hub.code));
        });
        button("", "Check status", () => {});
        button("", "Cancel", async () => {
          await request("/hub-link", "DELETE");
        });
      } else if (hub.available) {
        button(
          "Not linked",
          "Sign in to Aurral",
          async () => {
            const pending = await request("/hub-link", "POST");
            if (pending.state === "pending")
              host.open(pending.origin + "/link?code=" + encode(pending.code));
          },
          "Link a free Aurral account to sign in across servers, add friends, and share playlists.",
        );
      } else info("Aurral accounts are turned off.");
      if (p.admin()) link("Connect", "connect");
      return "Aurral account";
    }
    if (item === "password") {
      const { hasLocalPassword } = await request("/users/me/identities");
      const title = hasLocalPassword ? "Change password" : "Set password";
      group();
      button(
        "Password",
        title,
        async () => {
          const fields = [
            { name: "newPassword", label: "New password", autocomplete: "new-password" },
            { name: "confirmPassword", label: "Confirm password", autocomplete: "new-password" },
          ];
          if (hasLocalPassword)
            fields.unshift({
              name: "currentPassword",
              label: "Current password",
              autocomplete: "current-password",
            });
          const next = await host.secure(title, fields, title);
          if (!next) return;
          if (!next.newPassword || next.newPassword !== next.confirmPassword)
            throw Error("Passwords don’t match.");
          await request("/users/me/password", "POST", {
            currentPassword: next.currentPassword,
            newPassword: next.newPassword,
          });
          if (bootstrap.oidcEnabled && bootstrap.oidcOnly) return { effect: "logout" };
          const session = await request("/auth/login", "POST", {
            username: user.username,
            password: next.newPassword,
          }).catch(() => null);
          if (!session?.token) return { effect: "logout" };
          host.replaceSession(session.token);
          return { notice: "Password changed.", path: "profile" };
        },
        hasLocalPassword
          ? ""
          : "Set a local password to log in offline, use Subsonic apps, or unlink your Aurral account.",
      );
      return "Password";
    }
    if (item === "sign-in") {
      const { identities, hasLocalPassword } = await request("/users/me/identities");
      group();
      if (!identities.length) info("No connected accounts");
      for (const id of identities) {
        if (hasLocalPassword || identities.length > 1)
          button(
            id.displayName || id.providerKey,
            "Disconnect",
            async () => {
              await request("/users/me/identities/" + encode(id.id), "DELETE");
            },
            id.providerType,
            "Disconnect " + id.providerKey + "?",
          );
        else info(id.displayName || id.providerKey, "Connected", id.providerType);
      }
      if (!hasLocalPassword) link("Set password", "profile/password");
      return "Sign-in methods";
    }
    if (!user?.id) {
      group();
      info("Username", user?.username);
      return "Profile";
    }
    const [sessions, identities, sharing, shared, hub] = await Promise.all([
      request("/auth/sessions"),
      request("/users/me/identities"),
      has("blends") ? request("/users/me/blend") : null,
      request("/share-links"),
      request("/hub-link"),
    ]);
    p.cache.set("identities", identities.identities.length > 0);
    group();
    row("profile", "Username", "", user.username, "View profile");
    if (sharing)
      toggle(
        "Share listening on this server",
        "People on this server see what you play and get Blends with you.",
        sharing.enabled,
        async (enabled) => {
          await request("/users/me/blend", "PUT", { enabled });
        },
      );
    link("Shared links", "profile/shared-links", activeLinks(shared.links).length || "None");
    group("Aurral account");
    if (hub.state === "linked") link("@" + hub.handle, "profile/aurral-account", "Linked");
    else
      link(
        "Not linked",
        "profile/aurral-account",
        "Sign in to Aurral",
        "Link a free Aurral account to sign in across servers, add friends, and share playlists.",
      );
    group("Security & access");
    link("Password", "profile/password", identities.hasLocalPassword ? "Set" : "Not set");
    if (identities.identities.length || bootstrap.oidcEnabled || bootstrap.googleLoginEnabled)
      link("Sign-in methods", "profile/sign-in", count(identities.identities.length, "method"));
    link("Devices", "profile/devices", count(sessions.sessions.length, "device"));
    keyRow(p);
    return "Profile";
  });
  globalThis.AurralKeyRow = keyRow;
})();
