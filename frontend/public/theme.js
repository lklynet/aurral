try {
  const root = document.documentElement;
  const paint = JSON.parse(localStorage.getItem("aurralThemePaint:v1") || "null");
  const legacy = localStorage.getItem("aurralTheme");
  let appearance;
  if (paint) appearance = paint.appearance;
  else if (legacy === "light" || legacy === "dark") appearance = legacy;
  else appearance = localStorage.getItem("aurralThemeAppearance:v1");
  const prefersDark =
    typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;
  let mode;
  if (appearance === "light" || appearance === "dark") mode = appearance;
  else mode = prefersDark ? "dark" : "light";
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
    !(script && script.dataset.hosted) &&
    !location.pathname.endsWith("/oauth.html") &&
    typeof fetch === "function"
  ) {
    const base = script?.src
      ? new URL(script.src, location.href).pathname.replace(/\/theme\.js$/, "")
      : "";
    const apiBase = base + "/api";
    let token = "";
    // Asking Intl for the time zone here costs about 9 ms before first paint.
    let timeZone = "";
    try {
      timeZone = localStorage.getItem("aurral:tz") || "";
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
      fetchBootResponse(apiBase + "/discover");
      fetchBootResponse(
        apiBase + "/library?kind=albums&page=1&pageSize=20&sort=newest&source=all&compact=true",
      );
      if (timeZone) {
        fetchBootResponse(
          apiBase + "/discover/playlists/made-for-you?timeZone=" + encodeURIComponent(timeZone),
        );
      }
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
          apiBase + "/library/home?compact=true&source=" + encodeURIComponent(source || "all"),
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
      prefetchDetailRoute(routePath, apiBase, fetchBootResponse);
    }
    window.__AURRAL_BOOT__ = boot;
  }
} catch {}

function safeDecodeSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function prefetchDetailRoute(routePath, apiBase, fetchBootResponse) {
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const playlistMatch = /^\/(?:library\/playlists|flows)\/([^/]+)$/.exec(routePath);
  if (playlistMatch) {
    const playlistId = safeDecodeSegment(playlistMatch[1]);
    fetchBootResponse(apiBase + "/playlists/status");
    fetchBootResponse(apiBase + "/playlists/jobs/" + encodeURIComponent(playlistId));
    return;
  }
  const albumMatch = /^\/album\/([^/]+)$/.exec(routePath);
  if (albumMatch) {
    if (new URLSearchParams(location.search).get("preview") === "1") return;
    const albumRef = safeDecodeSegment(albumMatch[1]);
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
    return;
  }
  const artistMatch = /^\/artist\/([^/]+)$/.exec(routePath);
  if (!artistMatch) return;
  const artistMbid = safeDecodeSegment(artistMatch[1]);
  if (!uuidPattern.test(artistMbid)) return;
  const encoded = encodeURIComponent(artistMbid);
  fetchBootResponse(
    apiBase +
      "/artists/" +
      encoded +
      "?releaseTypes=Album%2CEP%2CSingle%2CLive%2CRemix%2CCompilation%2CDemo%2CBroadcast%2CSoundtrack%2CSpokenword%2COther&appearsOnLimit=24",
  );
  fetchBootResponse(apiBase + "/library/lookup/" + encoded);
}
