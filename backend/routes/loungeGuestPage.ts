import { Hono, type Context } from "hono";
import type { AppEnv } from "../middleware/requestUser.ts";
import { LOUNGE_GUEST_ASSETS, loungeGuestAssetPath } from "../services/loungeHosting.ts";
import { loungeService } from "../services/loungeService.ts";
import { sendFile } from "../services/fileResponses.ts";
import { getShareInstance } from "../services/shareLinks/store.ts";
import { sendViaNode } from "./shared/sendViaNode.ts";

const INSTANCE_ID_PATTERN = /^[A-Za-z0-9_-]{16}$/;
const COPIED_INVITE_TOKEN_PATTERN = /^([A-Za-z0-9_-]{22})(?:\s+\(code:\s*\d{4}\))?$/;

function guestTokenFromPath(raw: string) {
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {}
  return COPIED_INVITE_TOKEN_PATTERN.exec(decoded)?.[1] ?? null;
}

const MUSIC_ICON = '<span class="music-fallback-icon" aria-hidden="true"></span>';
const ALERT_ICON =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 8v4m0 4h.01"/></svg>';

const escapeHtml = (value: unknown) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? "",
  );

function guestPage({
  title,
  description,
  url,
  body,
  script = false,
}: {
  title: string;
  description: string;
  url: string;
  body: string;
  script?: boolean;
}) {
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
    ${script ? '<script src="/lounge-page.js" defer></script>' : ""}
  </body>
</html>`;
}

function unavailablePage(url: string, heading: string, message: string) {
  return guestPage({
    title: `${heading} · Aurral Lounge`,
    description: message,
    url,
    body: `<section class="lounge-empty">
      <h1>${escapeHtml(heading)}</h1>
      <p>${escapeHtml(message)}</p>
      <a class="btn btn-primary" href="/">Go to Aurral</a>
    </section>`,
  });
}

function loungePage({
  url,
  base,
  info,
}: {
  url: string;
  base: string;
  info: {
    hostName: string;
    listenerCount: number;
    isPlaying: boolean;
    guestQueueEnabled: boolean;
    guestManageQueueEnabled: boolean;
    browse: boolean;
  };
}) {
  const hostName = info.hostName || "Host";
  const count = Number(info.listenerCount || 1);
  const countText = `${count} ${info.isPlaying ? "listening" : "in room"}`;
  return guestPage({
    title: `${hostName}'s Lounge · Aurral`,
    description: `Listen together in ${hostName}'s Aurral Lounge.`,
    url,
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
            <button type="button" class="btn btn-secondary btn-sm" data-player-open-btn aria-expanded="false">⛶ Player</button>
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
            <div class="inline-error" role="alert" data-queue-manage-error hidden>
              <span data-queue-manage-error-text></span>
            </div>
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
        <a class="btn btn-primary" href="/">Go to Aurral</a>
      </section>

      <section class="player-mode" data-player-mode hidden role="dialog" aria-modal="true" aria-label="Now playing">
        <div class="pm-top">
          <button type="button" class="btn btn-ghost pm-close" data-pm-close aria-label="Close player">✕</button>
          <span></span>
          <button type="button" class="btn btn-ghost btn-sm" data-pm-lyrics>Lyrics</button>
        </div>
        <div class="pm-art" data-pm-art>${MUSIC_ICON}</div>
        <h2 class="pm-title" data-pm-title>Waiting for host</h2>
        <p class="pm-artist muted" data-pm-artist>No track playing yet</p>
        <p class="now-notice pm-notice" data-pm-notice hidden></p>
        <div class="progress-wrap pm-progress">
          <div class="progress-track"><div class="progress-fill" data-pm-progress-fill></div></div>
          <span class="time-label" data-pm-time-label>0:00 / 0:00</span>
        </div>
        <div class="pm-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-pm-mute-btn>Mute</button>
          <input type="range" min="0" max="1" step="0.02" value="0.8" class="volume-slider" aria-label="Volume" data-pm-volume-slider />
          <button type="button" class="btn btn-ghost-danger btn-sm" data-pm-leave-btn>Leave</button>
        </div>
      </section>
    </div>`,
  });
}

function pageResponse(c: Context<AppEnv>, body: string, status: 200 | 404) {
  c.header("Content-Type", "text/html; charset=utf-8");
  c.header("Cache-Control", "private, no-store");
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Robots-Tag", "noindex");
  return c.body(body, status);
}

export function createLoungeGuestPageApp() {
  const app = new Hono<AppEnv>({ strict: false });

  app.on(["GET", "HEAD"], "/l/:instanceId/:token", (c) => {
    const url = c.req.url;
    const instanceId = c.req.param("instanceId");
    const token = guestTokenFromPath(c.req.param("token"));
    if (!INSTANCE_ID_PATTERN.test(instanceId) || !token) {
      return pageResponse(
        c,
        unavailablePage(
          url,
          "This Lounge link is invalid",
          "Ask the host to copy the Lounge link again.",
        ),
        404,
      );
    }
    if (instanceId !== getShareInstance().id) {
      return pageResponse(
        c,
        unavailablePage(
          url,
          "This Lounge link is invalid",
          "Ask the host to copy the Lounge link again.",
        ),
        404,
      );
    }
    const info = loungeService.getPublicInfoByToken(token);
    if (!info) {
      return pageResponse(
        c,
        unavailablePage(
          url,
          "This Lounge isn't live right now",
          "It may have ended or the host closed it.",
        ),
        404,
      );
    }
    return pageResponse(
      c,
      loungePage({
        url,
        base: `/share/lounge/${encodeURIComponent(token)}`,
        info,
      }),
      200,
    );
  });

  for (const [pathname, asset] of LOUNGE_GUEST_ASSETS) {
    app.on(["GET", "HEAD"], pathname, async (c) => {
      c.header("Cache-Control", "public, max-age=0, must-revalidate");
      const sent = await sendViaNode(c, sendFile, loungeGuestAssetPath(asset.file), {
        contentType: asset.contentType,
        dotfiles: "deny",
      });
      return sent || c.text("Not found", 404);
    });
  }

  return app;
}
