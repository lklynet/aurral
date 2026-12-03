try {
  const root = document.documentElement;
  const paint = JSON.parse(localStorage.getItem("aurralThemePaint:v1") || "null");
  const legacy = localStorage.getItem("aurralTheme");
  const appearance = paint
    ? paint.appearance
    : legacy === "light" || legacy === "dark"
      ? legacy
      : localStorage.getItem("aurralThemeAppearance:v1");
  const mode =
    appearance === "light" || appearance === "dark"
      ? appearance
      : typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
  const colors = paint && paint[mode];
  if (colors && typeof colors === "object") {
    for (const [role, value] of Object.entries(colors)) {
      if (/^[a-z]+$/i.test(role) && /^#[\da-f]{6}(?:[\da-f]{2})?$/i.test(value)) {
        root.style.setProperty(
          `--aurral-${role.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`,
          value,
        );
      }
    }
  }
  if (paint && typeof paint.themeId === "string") root.dataset.themeId = paint.themeId;
  root.dataset.theme = mode;
  root.style.colorScheme = mode;
} catch {}

try {
  const script = document.currentScript;
  if (
    !script?.dataset?.hosted &&
    !location.pathname.endsWith("/oauth.html") &&
    typeof fetch === "function"
  ) {
    const base = script?.src
      ? new URL(script.src, location.href).pathname.replace(/\/theme\.js$/, "")
      : "";
    const apiBase = base + "/api";
    let token = "";
    try {
      token = localStorage.getItem("auth_token") || sessionStorage.getItem("auth_token") || "";
    } catch {}
    const headers = token ? { Authorization: "Bearer " + token } : {};
    const boot = {
      bootstrap: null,
      bootstrapValue: null,
      bootstrapInvalidated: false,
      abortBootstrap: null,
      libraryHome: null,
      libraryHomeValue: null,
      libraryHomeSource: "",
      libraryHomeInvalidated: false,
      abortLibraryHome: null,
      discoverHome: null,
      discoverHomeValue: null,
      discoverHomeInvalidated: false,
      abortDiscoverHome: null,
      responses: {},
      responsesInvalidated: false,
      responseAborts: [],
    };
    const fetchBootResponse = (url) => {
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 15000) : null;
      if (controller) boot.responseAborts.push(() => controller.abort());
      const promise = fetch(
        url,
        controller
          ? { headers, signal: controller.signal, redirect: "manual" }
          : { headers, redirect: "manual" },
      )
        .then((res) => {
          if (!res.ok || boot.responsesInvalidated) return null;
          const status = res.status;
          const contentType = res.headers.get("content-type") || "application/json";
          return res.text().then((body) => {
            if (boot.responsesInvalidated) return null;
            return { status, contentType, body };
          });
        })
        .catch(() => null)
        .finally(() => {
          if (timer !== null) clearTimeout(timer);
        });
      boot.responses[url] = promise;
    };
    const fetchBootJson = (url, isInvalidated, onAbort, onData) => {
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 15000) : null;
      if (controller) onAbort(() => controller.abort());
      return fetch(url, controller ? { headers, signal: controller.signal } : { headers })
        .then((res) => (res.ok && !isInvalidated() ? res.json() : null))
        .then((data) => {
          if (isInvalidated()) return null;
          onData(data);
          return data;
        })
        .catch(() => null)
        .finally(() => {
          if (timer !== null) clearTimeout(timer);
        });
    };
    boot.bootstrap = fetchBootJson(
      apiBase + "/health/bootstrap",
      () => boot.bootstrapInvalidated,
      (abort) => {
        boot.abortBootstrap = abort;
      },
      (data) => {
        boot.bootstrapValue = data;
      },
    );
    const routePath =
      base && location.pathname.startsWith(base)
        ? location.pathname.slice(base.length) || "/"
        : location.pathname;
    if (routePath === "/") {
      boot.discoverHome = fetchBootJson(
        apiBase + "/discover/home",
        () => boot.discoverHomeInvalidated,
        (abort) => {
          boot.abortDiscoverHome = abort;
        },
        (data) => {
          boot.discoverHomeValue = data;
        },
      );
    } else if (
      routePath === "/library" ||
      routePath === "/library/" ||
      routePath === "/library/home" ||
      routePath === "/library/home/"
    ) {
      const search = new URLSearchParams(location.search);
      if (search.get("preview") !== "1") {
        const rawSource = (search.get("source") || "").trim();
        const source = rawSource === "local" || rawSource.startsWith("friend:") ? rawSource : "";
        boot.libraryHomeSource = source;
        boot.libraryHome = fetchBootJson(
          apiBase + "/library/home?source=" + encodeURIComponent(source || "all"),
          () => boot.libraryHomeInvalidated,
          (abort) => {
            boot.abortLibraryHome = abort;
          },
          (data) => {
            boot.libraryHomeValue = data;
          },
        );
      }
    } else {
      const playlistMatch = /^\/(?:library\/playlists|flows)\/([^/]+)$/.exec(routePath);
      const albumMatch = /^\/album\/([^/]+)$/.exec(routePath);
      const artistMatch = /^\/artist\/([^/]+)$/.exec(routePath);
      const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (playlistMatch) {
        let playlistId = playlistMatch[1];
        try {
          playlistId = decodeURIComponent(playlistId);
        } catch {}
        fetchBootResponse(apiBase + "/playlists/status");
        fetchBootResponse(apiBase + "/playlists/jobs/" + encodeURIComponent(playlistId));
      } else if (albumMatch) {
        const search = new URLSearchParams(location.search);
        if (search.get("preview") !== "1") {
          let albumRef = albumMatch[1];
          try {
            albumRef = decodeURIComponent(albumRef);
          } catch {}
          if (/^\d+$/.test(albumRef)) {
            fetchBootResponse(
              apiBase +
                "/library?kind=tracks&page=1&pageSize=100&albumId=" +
                albumRef +
                "&source=all&availableOnly=false&compact=true",
            );
          } else if (uuidPattern.test(albumRef)) {
            const encoded = encodeURIComponent(albumRef);
            fetchBootResponse(apiBase + "/artists/release-group/" + encoded);
            fetchBootResponse(apiBase + "/artists/release-group/" + encoded + "/tracks");
          }
        }
      } else if (artistMatch) {
        let artistMbid = artistMatch[1];
        try {
          artistMbid = decodeURIComponent(artistMbid);
        } catch {}
        if (uuidPattern.test(artistMbid)) {
          const encoded = encodeURIComponent(artistMbid);
          fetchBootResponse(
            apiBase +
              "/artists/" +
              encoded +
              "?releaseTypes=Album%2CEP%2CSingle%2CLive%2CRemix%2CCompilation%2CDemo%2CBroadcast%2CSoundtrack%2CSpokenword%2COther&appearsOnLimit=24",
          );
          fetchBootResponse(apiBase + "/library/lookup/" + encoded);
        }
      }
    }
    window.__AURRAL_BOOT__ = boot;
  }
} catch {}
