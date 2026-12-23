// The browser and JavaScriptCore share request definitions. Each host owns its
// authenticated transport. Only display values and opaque row ids cross into Blood.
(() => {
  const field = (value) => String(value ?? "").replace(/[\0-\x1f]/g, " ");
  const line = (...fields) => fields.map(field).join("\t");
  const account = new Set(["profile", "listening", "appearance", "my-plugins"]);
  const server = new Set([
    "library",
    "downloads",
    "connect",
    "users",
    "notifications",
    "plugins",
    "system",
    "metadata",
  ]);
  const pages = new Map();
  const operations = new Map();
  function register(name, handler) {
    pages.set(name, handler);
  }
  function command(name, handler) {
    operations.set(name, handler);
  }
  function create(transport, host = {}) {
    let session,
      revision = 0,
      active;
    const cache = new Map();
    const request = async (path, method = "GET", body) => {
      if (!/^\/[A-Za-z0-9]/.test(path) || path.includes("\\") || /(?:^|\/)\.\.?(?:\/|$)/.test(path))
        throw Error("Invalid API path");
      let result = await transport(path, method, body);
      if (result.data?.error === "reauth_required" && path !== "/auth/reauth") {
        if (!result.data.methods?.includes("password"))
          throw Error("Sign in again to confirm your identity.");
        const credentials = await host.secure(
          "Confirm your password",
          [
            {
              name: "currentPassword",
              label: "Current password",
              autocomplete: "current-password",
            },
          ],
          "Continue",
        );
        if (!credentials) throw Error("The change was cancelled.");
        const login = await request("/auth/reauth", "POST", credentials);
        if (login?.token) host.replaceSession(login.token);
        result = await transport(path, method, body);
      }
      if (result.status === 401) throw Error("Sign in again to continue.");
      if (result.status === 403) throw Error("You don’t have permission to do that.");
      if (!(result.status >= 200 && result.status < 300))
        throw Error("Couldn’t complete the request. Try again.");
      return result.data;
    };
    const can = (name) => session?.user?.permissions?.[name] === true;
    const has = (feature) => session?.api?.features?.includes(feature) === true;
    const admin = () => can("accessSettings");
    const context = {
      request,
      has,
      can,
      admin,
      cache,
      host,
      signIn: (path, body) => transport(path, "POST", body),
      dialog(render) {
        return open("dialog", "", render);
      },
      get user() {
        return session?.user;
      },
      get bootstrap() {
        return session;
      },
    };
    async function bootstrap() {
      session = await request("/health/bootstrap");
      if (session.token) host.replaceSession?.(session.token);
      if (session.onboardingRequired || (!session.user && session.authRequired)) {
        host.forget?.();
        if (session.onboardingRequired) {
          const link = await request("/onboarding/hub-link").catch(() => null);
          session.hubOrigin = link?.origin || "";
        }
        return line(
          "guest",
          !!session.onboardingRequired,
          !!session.oidcEnabled,
          !!session.oidcOnly,
          !!session.googleLoginEnabled,
          !!session.hubSignInEnabled,
          !!session.hubOrigin,
        );
      }
      return line(
        "session",
        session.user?.username,
        admin(),
        can("accessPlaylists"),
        can("accessFlows"),
        can("addAlbum"),
        can("addArtist"),
        can("changeMonitoring"),
        !!session.wrapped,
        has("friends"),
        has("pluginPages"),
        session.user?.id,
        session.appVersion,
        host.server,
        has("smartRepeat"),
        has("streamTranscoding"),
        has("fullPreviews"),
        host.autoplay !== false,
      );
    }
    async function open(path, notice = "", dialog) {
      const [section, ...parts] = path.split("/");
      if (
        !dialog &&
        !(
          account.has(section) ||
          (section === "desktop" && host.desktop) ||
          (admin() && server.has(section))
        )
      )
        throw Error("You don’t have permission to open this setting.");
      const render = dialog || pages.get(section);
      if (!render) throw Error("This setting is unavailable.");
      const rows = [],
        actions = new Map();
      const id = ++revision;
      function row(kind, title = "", help = "", value = "", option = "", onChange = null) {
        const index = rows.length;
        rows.push(line(kind, title, help, value, option, index));
        if (onChange) actions.set(String(index), onChange);
      }
      const form = {
        ...context,
        path,
        item: parts.join("/"),
        row,
        save: async (patch, notice = "Saved.") => {
          await request("/settings", "POST", patch);
          return { notice };
        },
        group: (title = "", action = "", path = "") => row("group", title, "", action, path),
        note: (title, help = "") => row("note", title, help),
        info: (title, value = "", help = "") => row("info", title, help, value),
        link: (title, where, value = "", help = "") => row("link", title, help, value, where),
        toggle: (title, help, checked, apply) =>
          row("toggle", title, help, checked, "", () => apply(!checked)),
        button: (title, label, apply, help = "", confirm = "") =>
          row("button", title, help, label, confirm, (payload) => {
            if (confirm && payload.selection !== "yes")
              throw Error("Confirm the change to continue.");
            return apply(payload);
          }),
        check: (title, key, checked, help = "") => row("check", title, help, checked, key),
        select: (title, key, value, choices, help = "") =>
          row("select", title, help, value, [key, ...choices].join("|")),
        input: (title, key, value = "", help = "") => row("input", title, help, value, key),
        choice: (title, value, choices, apply, help = "") =>
          row("choice", title, help, value, choices.join("|"), ({ selection }) => {
            if (!choices.includes(selection)) throw Error("Choose a value from the list.");
            return apply(selection);
          }),
      };
      const title = await render(form);
      active = { id: String(id), path, actions, dialog };
      return [line("page", path, title, id, notice), ...rows].join("\n");
    }
    return async function dispatch(message) {
      try {
        const [header, ...content] = message.split("\n");
        const [kind, value, key, selection] = header.split("\t");
        if (kind === "session") {
          session = null;
          active = null;
          cache.clear();
          return await bootstrap();
        }
        if (!session) throw Error("Sign in again to continue.");
        if (
          (session.onboardingRequired || (!session.user && session.authRequired)) &&
          kind !== "auth"
        )
          throw Error("Sign in again to continue.");
        if (kind === "auth" && session.user && !session.onboardingRequired)
          throw Error("Already signed in.");
        if (kind === "find-settings") {
          const hits = globalThis.AurralShared.searchSettings(value || "", {
            canManageServer: admin(),
            desktop: !!host.desktop,
            signInMethods:
              session.googleLoginEnabled || session.oidcEnabled || cache.get("identities"),
            googleOAuth: has("googleOAuth"),
            friendLibraries: has("friendLibraries"),
            pluginsInstalled: cache.get("pluginsInstalled"),
            connectEnabled: cache.get("connectEnabled"),
            historyServers:
              cache.get("historyServers") ||
              (session.user?.role === "admin" ? ["navidrome", "plex", "jellyfin"] : ["plex"]),
          });
          return [
            line("matches", value),
            ...hits.map((hit) => line(hit.label, hit.section.label, hit.path)),
          ].join("\n");
        }
        if (kind === "settings") {
          active = null;
          return await open(value || "profile");
        }
        if (kind === "apply") {
          const action = active?.id === value && active.actions.get(key);
          if (!action) throw Error("These settings have changed. Please reopen them.");
          const fields = Object.fromEntries(content.map((entry) => entry.split("\t", 2)));
          const next = await action({ selection, fields });
          if (next?.preserve) return line("notice", next.notice);
          if (next?.redirect) return line("redirect", next.redirect, next.key, next.label);
          if (next?.effect) return line("effect", next.effect, next.value);
          if (next?.modal) return await context.dialog(next.modal);
          if (active.dialog && !next?.path) return line("effect", "changed", next?.notice);
          return await open(next?.path || active.path, next?.notice || "");
        }
        const op = operations.get(kind);
        if (op) return await op(context, header.split("\t").slice(1), content);
        throw Error("Unsupported action.");
      } catch (error) {
        return line(
          "error",
          error instanceof Error && error.constructor === Error
            ? error.message
            : "Couldn’t complete the request.",
        );
      }
    };
  }
  function queue(kind, tracks, currentIndex = 0, positionMs = 0, title = "", changed = 0) {
    return [
      line(kind, currentIndex, positionMs, title, changed),
      ...tracks.map((t, i) => {
        const path = t.streamPath;
        if (
          !/^\/(?:library|playlists)\/stream\/[a-zA-Z0-9_/.%-]+$/.test(path) ||
          path.includes("..")
        )
          throw Error("Invalid stream.");
        return line(
          t.libraryTrackId || 2000000000 + i,
          t.libraryAlbumId || globalThis.AurralPages.imageId(t.artworkUrl),
          t.durationMs || 0,
          t.title,
          t.artist,
          t.album,
          +!!t.userFavorite,
          t.songId || "",
          t.libraryArtistId ? "artist" : "",
          t.libraryArtistId,
          path,
        );
      }),
    ].join("\n");
  }
  globalThis.AurralClient = Object.freeze({ create, register, command, field, line, queue });
})();
