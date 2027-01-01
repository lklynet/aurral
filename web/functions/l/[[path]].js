import { getInstance, INSTANCE_ID_PATTERN, SHARE_TOKEN_PATTERN } from "../_shareInstances.js";
import { isShareOrigin } from "../../../lib/shareOrigin.ts";

const LOUNGE_TIMEOUT_MS = 5000;

const escapeHtml = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char],
  );

function securityHeaders(nonce, tunnelOrigin) {
  const originRule = tunnelOrigin ? ` ${tunnelOrigin}` : "";
  return {
    "Content-Security-Policy": [
      "default-src 'none'",
      "font-src 'self'",
      `connect-src 'self'${originRule}`,
      `img-src 'self'${originRule}`,
      `media-src 'self'${originRule}`,
      `style-src 'self' 'nonce-${nonce}'`,
      `script-src 'self' 'nonce-${nonce}'`,
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join("; "),
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex",
  };
}

function page({ title, description, url, nonce, body, script = false }) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <meta name="theme-color" content="#000000" />
    <title>${escapeHtml(title)}</title>
    <meta name="description" content="${escapeHtml(description)}" />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="Aurral" />
    <meta property="og:title" content="${escapeHtml(title)}" />
    <meta property="og:description" content="${escapeHtml(description)}" />
    <meta property="og:url" content="${escapeHtml(url)}" />
    <link rel="icon" href="/favicon.ico" sizes="any" />
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
    <link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png" />
    <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />
    <link rel="stylesheet" href="/lounge-page.css" />
  </head>
  <body>
    <header class="top">
      <a class="brand" href="/"><img src="/logo.svg" alt="" width="27" height="20" />Aurral Lounge</a>
      <span class="top-status" data-top-status></span>
    </header>
    <main>${body}</main>
    ${script ? `<script src="/lounge-page.js" defer nonce="${nonce}"></script>` : ""}
  </body>
</html>`;
}

function unavailablePage(url, nonce, heading, message) {
  return page({
    title: `${heading} · Aurral Lounge`,
    description: message,
    url,
    nonce,
    body: `<section class="lounge-empty">
      <h1>${escapeHtml(heading)}</h1>
      <p>${escapeHtml(message)}</p>
      <a class="btn btn-primary" href="/">Go to aurral.org</a>
    </section>`,
  });
}

const MUSIC_ICON = '<span class="music-fallback-icon" aria-hidden="true"></span>';
const ALERT_ICON =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 8v4m0 4h.01"/></svg>';

function loungePage({ url, nonce, base, info }) {
  const hostName = info.hostName || "Host";
  const count = Number(info.listenerCount || 1);
  const countText = `${count} ${info.isPlaying ? "listening" : "in room"}`;
  return page({
    title: `${hostName}'s Lounge · Aurral`,
    description: `Listen together in ${hostName}'s Aurral Lounge.`,
    url,
    nonce,
    script: true,
    body: `<div class="lounge" data-lounge-base="${escapeHtml(base)}" data-host-name="${escapeHtml(hostName)}" data-browse="${info.browse ? "true" : "false"}">
      <section class="gate" data-gate>
        <div class="gate-head">
          <h1>Join ${escapeHtml(hostName)}'s Lounge</h1>
          <p class="muted"><span data-code-hint>Enter the 4-digit code from the host. </span>${escapeHtml(countText)}.</p>
        </div>
        <form class="gate-form" data-join-form novalidate>
          <label class="field">
            <span class="field-label">Access code</span>
            <input
              type="text"
              inputmode="numeric"
              pattern="[0-9]*"
              maxlength="4"
              autocomplete="one-time-code"
              placeholder="0000"
              class="input input-code"
              data-code-input
              required
            />
          </label>
          <label class="field">
            <span class="field-label">Your name</span>
            <input
              type="text"
              maxlength="40"
              autocomplete="nickname"
              placeholder="Guest"
              class="input"
              data-name-input
            />
          </label>
          <p class="error" role="alert" data-join-error hidden></p>
          <button type="submit" class="btn btn-primary btn-block" data-join-submit>Join and listen</button>
        </form>
        <p class="muted">Streams directly from the host's Aurral server.</p>
      </section>

      <section class="room" data-room hidden>
        <div class="room-head">
          <div class="room-title-row">
            <span class="dot-live" aria-hidden="true"></span>
            <h1 data-room-title>${escapeHtml(hostName)}'s Lounge</h1>
          </div>
          <div class="room-head-actions">
            <span class="subtle" data-sync-label hidden></span>
            <button type="button" class="btn btn-ghost-danger" data-leave-btn>Leave</button>
          </div>
        </div>

        <div class="autoplay-banner" data-autoplay-banner hidden>
          <span>Browser paused audio until you tap.</span>
          <button type="button" class="btn btn-primary btn-sm" data-resume-audio>Tap to listen</button>
        </div>

        <div class="now-block">
          <div class="now-art" data-now-art>${MUSIC_ICON}</div>
          <div class="now-meta">
            <div class="now-title" data-now-title>Waiting for host</div>
            <div class="now-artist" data-now-artist>No track playing yet</div>
            <div class="now-notice" data-now-notice hidden></div>
            <div class="progress-wrap">
              <div class="progress-track"><div class="progress-fill" data-progress-fill></div></div>
              <span class="time-label" data-time-label>0:00 / 0:00</span>
            </div>
          </div>
        </div>

        <div class="toolbar">
          <div class="toolbar-group">
            <button type="button" class="btn btn-secondary btn-sm" data-lyrics-toggle aria-expanded="false">Lyrics</button>
            <button type="button" class="btn btn-secondary btn-sm" data-mute-btn>Mute</button>
            <input type="range" min="0" max="1" step="0.02" value="0.8" class="volume-slider" aria-label="Volume" data-volume-slider />
          </div>
          <div class="listeners" data-listeners></div>
        </div>

        <section class="lyrics-panel" data-lyrics-panel hidden>
          <div class="lyrics-body" data-lyrics-body></div>
        </section>

        <div class="room-sections">
          <section class="queue-section">
            <div class="section-bar">
              <h2 class="section-heading">Up next</h2>
              <button type="button" class="section-show-all" data-queue-toggle aria-expanded="false" hidden></button>
            </div>
            <p class="muted" data-queue-empty>Nothing queued yet.</p>
            <ul class="track-list" data-queue-list></ul>
          </section>

          <section class="search-section" data-search-section>
            <p class="muted" data-queue-locked hidden>The host locked the queue.</p>
            <div class="add-body" data-add-body>
              <h2 class="section-heading">Add to queue</h2>
              <div class="search-box" data-search-box>
                <input
                  type="search"
                  class="input"
                  placeholder="Search ${escapeHtml(hostName)}'s Library"
                  aria-label="Search ${escapeHtml(hostName)}'s Library"
                  data-search-input
                />
              </div>
              <div class="inline-error" role="alert" data-search-error hidden>
                ${ALERT_ICON}
                <span data-search-error-text>Couldn't search the Library.</span>
                <button type="button" class="btn btn-ghost btn-sm" data-search-retry>Try again</button>
              </div>
              <div class="inline-error" role="alert" data-queue-error hidden>
                ${ALERT_ICON}
                <span data-queue-error-text></span>
              </div>
              <p class="muted" data-search-loading hidden>Searching...</p>
              <p class="muted" data-search-empty hidden>No tracks found.</p>
              <ul class="track-list" data-search-results hidden></ul>
              <div class="browse-region" data-browse-region hidden></div>
            </div>
          </section>
        </div>
      </section>

      <section class="lounge-empty" data-ended hidden>
        <h1 data-ended-title>Lounge ended</h1>
        <p data-ended-message>The host closed this Lounge.</p>
        <a class="btn btn-primary" href="/">Go to aurral.org</a>
      </section>
    </div>`,
  });
}

async function fetchPublicLoungeInfo(db, instanceId, token) {
  try {
    const instance = await getInstance(db, instanceId);
    const tunnelUrl = instance?.tunnel_url;
    if (!tunnelUrl || !isShareOrigin(tunnelUrl)) return null;
    const base = `${tunnelUrl}/share/lounge/${token}`;
    const response = await fetch(base, {
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(LOUNGE_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body = await response.json();
    if (!body?.active) return null;
    return {
      tunnelOrigin: new URL(tunnelUrl).origin,
      base,
      info: {
        hostName: typeof body.hostName === "string" ? body.hostName : "Host",
        listenerCount: Number.isFinite(body.listenerCount) ? body.listenerCount : 1,
        isPlaying: Boolean(body.isPlaying),
        guestQueueEnabled: body.guestQueueEnabled !== false,
        browse: body.browse === true,
      },
    };
  } catch {
    return null;
  }
}

export async function onRequest({ request, params, env }) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const segments = Array.isArray(params?.path) ? params.path : [params?.path].filter(Boolean);
  const nonce = crypto.randomUUID().replace(/-/g, "");
  if (segments.length !== 2) {
    return new Response(
      unavailablePage(
        request.url,
        nonce,
        "This Lounge link is incomplete",
        "Ask the host to copy the Lounge link again.",
      ),
      {
        status: 404,
        headers: { "Content-Type": "text/html; charset=utf-8", ...securityHeaders(nonce, "") },
      },
    );
  }
  const [instanceId, token] = segments;
  if (!INSTANCE_ID_PATTERN.test(instanceId) || !SHARE_TOKEN_PATTERN.test(token)) {
    return new Response(
      unavailablePage(
        request.url,
        nonce,
        "This Lounge link is invalid",
        "Ask the host to copy the Lounge link again.",
      ),
      {
        status: 404,
        headers: { "Content-Type": "text/html; charset=utf-8", ...securityHeaders(nonce, "") },
      },
    );
  }

  const resolved = await fetchPublicLoungeInfo(env?.SHARE_DB, instanceId, token);
  if (!resolved) {
    return new Response(
      unavailablePage(
        request.url,
        nonce,
        "This Lounge isn't live right now",
        "It may have ended or the host's server is offline.",
      ),
      {
        status: 404,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "private, no-store",
          ...securityHeaders(nonce, ""),
        },
      },
    );
  }

  return new Response(
    loungePage({
      url: request.url,
      nonce,
      base: resolved.base,
      info: resolved.info,
    }),
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "private, no-store",
        ...securityHeaders(nonce, resolved.tunnelOrigin),
      },
    },
  );
}
