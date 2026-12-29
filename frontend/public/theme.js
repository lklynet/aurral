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

function isDifferentConnectHash(pathname, hash, activeAddress) {
  if (pathname !== "/" || !hash.startsWith("#https://")) return false;
  try {
    const hashUrl = new URL(hash.slice(1));
    if (hashUrl.protocol !== "https:" || !hashUrl.hostname.endsWith(".aurral.dev")) return false;
    if (hashUrl.username || hashUrl.password || hashUrl.href !== hashUrl.origin + "/") return false;
    return hashUrl.origin !== activeAddress;
  } catch {
    return false;
  }
}

function readStoredActiveServer() {
  const parsed = JSON.parse(localStorage.getItem("aurral.servers") || "null");
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.servers)) return null;
  return (
    parsed.servers.find(
      (entry) => entry && typeof entry.address === "string" && entry.address === parsed.active,
    ) || null
  );
}

function resolveHostedBootTarget() {
  if (typeof window !== "undefined" && window.aurralDesktop) return null;
  const pathname = location.pathname;
  if (pathname === "/pair" || pathname === "/connect" || pathname === "/connect/callback") {
    return null;
  }
  const active = readStoredActiveServer();
  if (!active) return null;
  try {
    const serverUrl = new URL(active.address);
    if (serverUrl.protocol !== "https:" && serverUrl.protocol !== "http:") return null;
    if (isDifferentConnectHash(pathname, location.hash, active.address)) return null;
    return {
      address: active.address,
      origin: serverUrl.origin,
      token: typeof active.token === "string" ? active.token : "",
    };
  } catch {
    return null;
  }
}

function appendPreconnect(origin) {
  if (typeof document.createElement !== "function") return;
  const link = document.createElement("link");
  link.rel = "preconnect";
  link.href = origin;
  link.crossOrigin = "anonymous";
  document.head.appendChild(link);
}

function prefetchInitialRoute(
  routePath,
  apiBase,
  timeZone,
  boot,
  fetchBootResponse,
  fetchBootJson,
) {
  if (routePath === "/") {
    fetchBootResponse(apiBase + "/discover");
    fetchBootResponse(
      apiBase + "/library?kind=albums&page=1&pageSize=20&sort=newest&source=all&compact=true",
    );
    if (timeZone) {
      fetchBootResponse(
        apiBase +
          "/discover/playlists/explore?category=home&timeZone=" +
          encodeURIComponent(timeZone),
      );
      fetchBootResponse(
        apiBase + "/discover/playlists/made-for-you?timeZone=" + encodeURIComponent(timeZone),
      );
    }
    return;
  }
  if (
    routePath === "/library" ||
    routePath === "/library/" ||
    routePath === "/library/home" ||
    routePath === "/library/home/"
  ) {
    const search = new URLSearchParams(location.search);
    if (search.get("preview") === "1") return;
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
    return;
  }
  prefetchDetailRoute(routePath, apiBase, fetchBootResponse);
}

function readBootAuthPrefs(hostedTarget) {
  let token = hostedTarget ? hostedTarget.token : "";
  // Asking Intl for the time zone here costs about 9 ms before first paint.
  let timeZone = "";
  try {
    timeZone = localStorage.getItem("aurral:tz") || "";
    if (!hostedTarget) {
      token = localStorage.getItem("auth_token") || sessionStorage.getItem("auth_token") || "";
    }
  } catch {}
  return { token, timeZone };
}

function createBootFetchers(boot, headers, credentials) {
  const buildFetchInit = (signal, extra) => {
    const init = { headers, ...extra };
    if (credentials) init.credentials = credentials;
    if (signal) init.signal = signal;
    return init;
  };
  const fetchBootResponse = (url) => {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 15000) : null;
    if (controller) boot.responseAborts.push(() => controller.abort());
    const parsed = new URL(url, location.href);
    const key = parsed.pathname + parsed.search;
    boot.responses[key] = fetch(url, buildFetchInit(controller?.signal, { redirect: "manual" }))
      .then((res) => {
        if (!res.ok || boot.responsesInvalidated) return null;
        const status = res.status;
        const contentType = res.headers.get("content-type") || "application/json";
        return res
          .text()
          .then((body) => (boot.responsesInvalidated ? null : { status, contentType, body }));
      })
      .catch(() => null)
      .finally(() => {
        if (timer !== null) clearTimeout(timer);
      });
  };
  const fetchBootJson = (url, isInvalidated, onAbort, onData) => {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 15000) : null;
    if (controller) onAbort(() => controller.abort());
    return fetch(url, buildFetchInit(controller?.signal))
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
  return { fetchBootResponse, fetchBootJson };
}

function resolveBootContext() {
  const script = document.currentScript;
  const isHosted = Boolean(script?.dataset.hosted);
  if (location.pathname.endsWith("/oauth.html") || typeof fetch !== "function") return null;
  if (isHosted) {
    const target = resolveHostedBootTarget();
    if (!target) return null;
    appendPreconnect(target.origin);
    const { token, timeZone } = readBootAuthPrefs(target);
    return {
      apiBase: target.address + "/api",
      base: "",
      origin: target.address,
      token,
      timeZone,
      credentials: "omit",
      shouldPrefetchRoute: Boolean(token),
    };
  }
  const base = script?.src
    ? new URL(script.src, location.href).pathname.replace(/\/theme\.js$/, "")
    : "";
  const { token, timeZone } = readBootAuthPrefs(null);
  return {
    apiBase: base + "/api",
    base,
    origin: "",
    token,
    timeZone,
    credentials: undefined,
    shouldPrefetchRoute: true,
  };
}

function startBootPrefetch() {
  const ctx = resolveBootContext();
  if (!ctx) return;
  const headers = ctx.token ? { Authorization: "Bearer " + ctx.token } : {};
  const boot = {
    origin: ctx.origin,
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
  const { fetchBootResponse, fetchBootJson } = createBootFetchers(boot, headers, ctx.credentials);
  boot.bootstrap = fetchBootJson(
    ctx.apiBase + "/health/bootstrap",
    () => boot.bootstrapInvalidated,
    (abort) => {
      boot.abortBootstrap = abort;
    },
    (data) => {
      boot.bootstrapValue = data;
    },
  );
  if (ctx.shouldPrefetchRoute) {
    const routePath =
      ctx.base && location.pathname.startsWith(ctx.base)
        ? location.pathname.slice(ctx.base.length) || "/"
        : location.pathname;
    prefetchInitialRoute(
      routePath,
      ctx.apiBase,
      ctx.timeZone,
      boot,
      fetchBootResponse,
      fetchBootJson,
    );
  }
  window.__AURRAL_BOOT__ = boot;
}

try {
  startBootPrefetch();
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
